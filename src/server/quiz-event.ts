import { DurableObject } from "cloudflare:workers";
import { parseConfig, TIEBREAK_SECONDS, type EventConfig } from "../shared/config";
import {
  CLOSE_UNAUTHORIZED,
  type AdminCommand,
  type AnswerInput,
  type AnswerResult,
  type AnswerStatus,
  type ApiResult,
  type EventState,
  type ExportKind,
  type Role,
  type ServerMessage,
} from "../shared/protocol";
import { isAdminKey } from "./auth";
import { buildCsv } from "./export";
import { isRole, parseAnswer, parseParticipantId } from "./input";
import {
  recover,
  register,
  type JoinResponse,
  type RegisterInput,
} from "./participants";
import { computeStandings, EMPTY_STANDINGS, type Standings } from "./scoring";
import { Throttle } from "./throttle";
import { buildState, type Participant, type Progress, type Snapshot } from "./views";

/** 回答数などの更新を送る間隔の下限 */
const COUNTS_INTERVAL_MS = 500;
/** 待機中の参加者へ、参加者数の更新を送る間隔の下限 */
const LOBBY_INTERVAL_MS = 3000;
/** 管理キーの照合が済んでいない司会ソケットを、同時に持てる数 */
const MAX_PENDING_ADMIN_SOCKETS = 5;

const INITIAL_PROGRESS: Progress = {
  phase: "idle",
  number: null,
  round: 0,
  startedAt: 0,
  deadline: 0,
  lastAnswerAt: null,
  asked: [],
  revealed: [],
};

/** ソケットに添付する情報。休止しても残る */
interface Attachment {
  role: Role;
  /** `hello`・`auth`が済んでいて、状態を送ってよい */
  ready: boolean;
  participantId: string | null;
  connectedAt: number;
  /** 司会画面の小窓。状態は配るが、接続中のスクリーンには数えない */
  preview?: boolean;
}

/** SQLiteの内容の写し。配信のたびに全行を読まないためのもので、休止で消えたら読み直す */
interface Data {
  participants: Map<string, Participant>;
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>;
  /** 数値予想問題の番号 → 参加者ID → 予想値 */
  guesses: Map<number, Map<string, number>>;
}

/** 回答の保存先。通常の問題と同点決勝で、受付の手順は同じ */
const CHOICE_TABLES = { answers: "answers", ids: "answer_ids", column: "choice" } as const;
const GUESS_TABLES = {
  answers: "tiebreak_answers",
  ids: "tiebreak_answer_ids",
  column: "value",
} as const;

const fail = (error: string, details?: string[]): ApiResult => ({ ok: false, error, details });

const ENDED_MESSAGE = "この大会は終了しました";
const ended = (): JoinResponse => ({ status: 410, body: { ok: false, error: ENDED_MESSAGE } });

/**
 * 大会1つを担当するDurable Object。進行の状態・参加者・回答を持ち、全画面へ配る。
 *
 * WebSocketはHibernation API（`ctx.acceptWebSocket`）で受ける。`server.accept()`と
 * `addEventListener`で受けると、接続がある間ずっと実行時間が課金される。
 * 休止から戻るとメモリ上の値は消えるため、残したい状態はSQLiteかソケットの添付に置く。
 */
export class QuizEvent extends DurableObject<Env> {
  private cache: Data | null = null;
  private readonly liveCounts = new Throttle(COUNTS_INTERVAL_MS, () =>
    this.broadcast(["screen", "admin"]),
  );
  private readonly lobbyCounts = new Throttle(LOBBY_INTERVAL_MS, () => {
    if (this.progress().phase === "idle") this.broadcast(["player"]);
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 生存確認はDurable Objectを起こさずに返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    // 前の版へ戻しても読み書きできるように、以後の変更は列・テーブルの追加に限る
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS participants (
        id TEXT PRIMARY KEY,
        nickname TEXT NOT NULL,
        team_code TEXT,
        recovery_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS answers (
        participant_id TEXT NOT NULL,
        question INTEGER NOT NULL,
        choice INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (participant_id, question)
      );
      -- 記録した回答のID。送り直しや、遅れて届いた古い回答を二重に扱わないために持つ
      CREATE TABLE IF NOT EXISTS answer_ids (
        participant_id TEXT NOT NULL,
        answer_id TEXT NOT NULL,
        question INTEGER NOT NULL,
        round INTEGER NOT NULL,
        choice INTEGER NOT NULL,
        PRIMARY KEY (participant_id, answer_id)
      );
      -- 登録の送り直しで、参加者が増えないようにする
      CREATE TABLE IF NOT EXISTS registrations (
        request_id TEXT PRIMARY KEY,
        participant_id TEXT NOT NULL
      );
      -- 復帰の失敗。総当たりを防ぐために直近1分だけを数える
      CREATE TABLE IF NOT EXISTS recovery_failures (
        ip_hash TEXT NOT NULL,
        nickname TEXT NOT NULL,
        failed_at INTEGER NOT NULL
      );
      -- 同点決勝（数値予想問題）の予想値と、記録した回答のID
      CREATE TABLE IF NOT EXISTS tiebreak_answers (
        participant_id TEXT NOT NULL,
        question INTEGER NOT NULL,
        value REAL NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (participant_id, question)
      );
      CREATE TABLE IF NOT EXISTS tiebreak_answer_ids (
        participant_id TEXT NOT NULL,
        answer_id TEXT NOT NULL,
        question INTEGER NOT NULL,
        round INTEGER NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (participant_id, answer_id)
      );
    `);
  }

  // ---- Workerから呼ぶ操作（RPC） ----

  async register(input: RegisterInput): Promise<JoinResponse> {
    if (this.ended()) return ended();
    return register(
      this.ctx.storage.sql,
      input,
      () => this.config(),
      (participant) => this.addParticipant(participant),
    );
  }

  async recover(input: { nickname: string; code: string; ip: string }): Promise<JoinResponse> {
    if (this.ended()) return ended();
    return recover(this.ctx.storage.sql, input);
  }

  /**
   * 参加者を追加する。画面からの登録は`register`を使う。
   * 復帰コードはそのまま渡さず、照合用のハッシュにして渡す。
   */
  addParticipant(input: {
    nickname: string;
    teamCode: string | null;
    recoveryHash: string;
  }): string {
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO participants (id, nickname, team_code, recovery_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      input.nickname,
      input.teamCode,
      input.recoveryHash,
      Date.now(),
    );
    this.cache?.participants.set(id, {
      id,
      nickname: input.nickname,
      teamCode: input.teamCode,
    });
    this.liveCounts.request();
    this.lobbyCounts.request();
    return id;
  }

  uploadConfig(input: unknown): ApiResult {
    const parsed = parseConfig(input);
    if (!parsed.ok) return fail("設定に誤りがあります", parsed.errors);

    const progress = this.progress();
    if (progress.phase !== "idle") return fail("待機中にしてから読み込んでください");
    if (this.data().answers.size > 0 || this.data().guesses.size > 0) {
      return fail("回答が残っています。回答をリセットしてから読み込んでください");
    }
    // 登録済みの参加者が、チームなしや無いチームの所属にならないようにする
    const { mode, teams } = parsed.config;
    const allowed: (string | null)[] = mode === "team" ? teams.map((team) => team.code) : [null];
    const participants = [...this.data().participants.values()];
    if (participants.some((participant) => !allowed.includes(participant.teamCode))) {
      return fail("参加者の所属が新しいチーム設定と合いません。全体をリセットしてから読み込んでください");
    }

    this.ctx.storage.kv.put("config", parsed.config);
    this.ctx.storage.kv.delete("ended");
    this.saveProgress({ ...INITIAL_PROGRESS, round: progress.round });
    this.broadcast();
    return { ok: true };
  }

  exportCsv(kind: ExportKind): { ok: true; csv: string } | { ok: false; error: string } {
    const { config, standings } = this.snapshot();
    if (!config) return { ok: false, error: "大会の設定が読み込まれていません" };
    const { participants, answers, guesses } = this.data();
    const csv = buildCsv(kind, {
      config,
      standings,
      participants: [...participants.values()],
      answers,
      guesses,
    });
    return { ok: true, csv };
  }

  /**
   * 大会のデータ（設定・参加者・回答）を丸ごと消し、「終了」の印だけを残す。
   * テーブルはコンストラクタでしか作らないため、`deleteAll()`は使わず行を消す。
   */
  async deleteData(): Promise<ApiResult> {
    this.deleteRecords(true);
    this.ctx.storage.kv.delete("config");
    this.ctx.storage.kv.put("ended", true);
    // 通し番号は戻さない（削除前の回答が送り直されても受け付けないように）
    this.saveProgress({ ...INITIAL_PROGRESS, round: this.progress().round });
    await this.ctx.storage.deleteAlarm();
    this.broadcast();
    return { ok: true };
  }

  async command(command: AdminCommand): Promise<ApiResult> {
    const expired = this.expire();
    const result = await this.apply(command);
    // 操作が失敗しても、締め切った場合は配る（後のアラームでは配られない）
    if (result.ok || expired) this.broadcast();
    return result;
  }

  getState(role: Role, participantId: string | null): EventState {
    if (this.expire()) this.broadcast();
    return buildState(this.snapshot(), role, participantId);
  }

  /** 回答を受け付ける。今の問題に無い選択肢なら`null`。 */
  answer(participantId: string | null, input: AnswerInput): AnswerResult | null {
    const expired = this.expire();
    const result = this.record(participantId, input);
    if (expired) this.broadcast();
    return result;
  }

  // ---- WebSocket ----

  override async fetch(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const role = params.get("role") ?? "player";
    if (!isRole(role)) return new Response("invalid role", { status: 400 });

    if (role === "admin") this.closeStalePendingAdmins();

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    // スクリーンは公開情報だけなので、すぐ送る
    const ready = role === "screen";
    server.serializeAttachment({
      role,
      ready,
      participantId: null,
      connectedAt: Date.now(),
      preview: role === "screen" && params.get("preview") === "1",
    } satisfies Attachment);
    if (ready) {
      this.sendState(server);
      this.liveCounts.request();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment;
    let data: Record<string, unknown> = {};
    if (typeof message === "string" && message.length <= 4096) {
      try {
        data = (JSON.parse(message) ?? {}) as Record<string, unknown>;
      } catch {
        // 下でbad_messageを返す
      }
    }

    if (data.type === "hello" && attachment.role === "player") {
      const participantId = parseParticipantId(data.participantId);
      ws.serializeAttachment({ ...attachment, ready: true, participantId });
      if (this.expire()) this.broadcast();
      else this.sendState(ws);
      this.liveCounts.request();
      return;
    }

    if (data.type === "auth" && attachment.role === "admin") {
      if (!(await isAdminKey(this.env, data.key))) {
        this.send(ws, { type: "error", code: "unauthorized" });
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      ws.serializeAttachment({ ...attachment, ready: true });
      if (this.expire()) this.broadcast();
      else this.sendState(ws);
      this.liveCounts.request();
      return;
    }

    if (data.type === "answer" && attachment.role === "player" && attachment.ready) {
      const input = parseAnswer(data);
      const result = input && this.answer(attachment.participantId, input);
      if (result) {
        this.send(ws, { type: "answerResult", result });
        return;
      }
    }

    this.send(ws, { type: "error", code: "bad_message" });
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // 1005・1006は送信できない予約コード
    ws.close(code === 1005 || code === 1006 ? 1000 : code);
    this.liveCounts.request();
  }

  override async alarm(): Promise<void> {
    if (this.expire()) {
      this.broadcast();
      return;
    }
    const progress = this.progress();
    if (progress.phase === "question") await this.ctx.storage.setAlarm(progress.deadline);
  }

  // ---- 内部 ----

  private config(): EventConfig | null {
    return this.ctx.storage.kv.get<EventConfig>("config") ?? null;
  }

  private ended(): boolean {
    return this.ctx.storage.kv.get<boolean>("ended") === true;
  }

  private deleteRecords(withParticipants: boolean): void {
    const { sql } = this.ctx.storage;
    sql.exec("DELETE FROM answers");
    sql.exec("DELETE FROM answer_ids");
    sql.exec("DELETE FROM tiebreak_answers");
    sql.exec("DELETE FROM tiebreak_answer_ids");
    if (withParticipants) {
      sql.exec("DELETE FROM participants");
      sql.exec("DELETE FROM registrations");
      sql.exec("DELETE FROM recovery_failures");
    }
    this.cache = null;
  }

  private progress(): Progress {
    return this.ctx.storage.kv.get<Progress>("progress") ?? INITIAL_PROGRESS;
  }

  private saveProgress(progress: Progress): void {
    this.ctx.storage.kv.put("progress", progress);
  }

  private data(): Data {
    if (this.cache) return this.cache;

    const sql = this.ctx.storage.sql;
    const participants = new Map<string, Participant>();
    for (const row of sql.exec<{ id: string; nickname: string; team_code: string | null }>(
      "SELECT id, nickname, team_code FROM participants ORDER BY created_at",
    )) {
      participants.set(row.id, { id: row.id, nickname: row.nickname, teamCode: row.team_code });
    }

    const read = ({ answers, column }: typeof CHOICE_TABLES | typeof GUESS_TABLES) => {
      const byQuestion: Data["answers"] = new Map();
      for (const row of sql.exec<{ participant_id: string; question: number; value: number }>(
        `SELECT participant_id, question, ${column} AS value FROM ${answers}`,
      )) {
        let byParticipant = byQuestion.get(row.question);
        if (!byParticipant) byQuestion.set(row.question, (byParticipant = new Map()));
        byParticipant.set(row.participant_id, row.value);
      }
      return byQuestion;
    };

    return (this.cache = { participants, answers: read(CHOICE_TABLES), guesses: read(GUESS_TABLES) });
  }

  /** 猶予時間が過ぎていれば締め切る。締め切ったら`true`（呼び出し側が配信する）。 */
  private expire(): boolean {
    const progress = this.progress();
    if (progress.phase !== "question" || Date.now() < progress.deadline) return false;
    this.saveProgress({ ...progress, phase: "closed" });
    return true;
  }

  private async apply(command: AdminCommand): Promise<ApiResult> {
    const config = this.config();
    const progress = this.progress();
    const { sql } = this.ctx.storage;

    switch (command.type) {
      case "open": {
        if (!config) return fail("大会の設定が読み込まれていません");
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");

        const number = command.number ?? Math.max(0, ...progress.asked) + 1;
        const question = config.questions[number - 1];
        if (!question) {
          return fail(command.number === undefined ? "次の問題はありません" : "その番号の問題はありません");
        }

        // 出し直しは、その問題の回答を消してやり直す
        sql.exec("DELETE FROM answers WHERE question = ?", number);
        sql.exec("DELETE FROM answer_ids WHERE question = ?", number);
        this.cache = null;

        const now = Date.now();
        const deadline = now + (question.seconds + config.graceSeconds) * 1000;
        this.saveProgress({
          ...progress,
          phase: "question",
          number,
          tiebreak: null,
          round: progress.round + 1,
          startedAt: now,
          deadline,
          lastAnswerAt: null,
          asked: [...new Set([...progress.asked, number])],
          revealed: progress.revealed.filter((item) => item !== number),
          // 得点が変わるので、同点決勝はやり直しになる
          tiebreakResults: progress.revealed.includes(number) ? [] : progress.tiebreakResults,
        });
        await this.ctx.storage.setAlarm(deadline);
        return { ok: true };
      }

      case "openTiebreak": {
        if (!config) return fail("大会の設定が読み込まれていません");
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        if (config.tiebreak.type !== "numeric") return fail("同点決勝を行わない設定です");
        // ここで別の出題に移ると、締め切った問題を発表できなくなる
        if (progress.phase === "closed" && progress.number !== null) {
          return fail("締め切った問題の正解を発表してから出してください");
        }

        const number = command.number ?? Math.max(0, ...(progress.tiebreakAsked ?? [])) + 1;
        const question = config.tiebreakQuestions[number - 1];
        if (!question) return fail("出せる数値予想問題がありません");

        // 出し直しは、その問題と後に反映した結果を外した順位で対象を決める。
        // 後の問題は、この問題で残った人に出したもので、順番が変わると同点を分けられない
        const results = progress.tiebreakResults ?? [];
        const index = results.findIndex((item) => item.number === number);
        const tiebreakResults = index < 0 ? results : results.slice(0, index);
        const { ties } = this.standings(config, { ...progress, tiebreakResults });
        if (ties.length === 0) return fail("同点決勝が必要な同点はありません");

        for (const table of [GUESS_TABLES.answers, GUESS_TABLES.ids]) {
          sql.exec(`DELETE FROM ${table} WHERE question = ?`, number);
        }
        this.cache = null;

        const now = Date.now();
        // 版を上げる前に読み込んだ設定には`seconds`が無い
        const seconds = question.seconds ?? TIEBREAK_SECONDS;
        const deadline = now + (seconds + config.graceSeconds) * 1000;
        this.saveProgress({
          ...progress,
          phase: "question",
          number: null,
          tiebreak: { number, groups: ties },
          round: progress.round + 1,
          startedAt: now,
          deadline,
          lastAnswerAt: null,
          tiebreakAsked: [...new Set([...(progress.tiebreakAsked ?? []), number])],
          tiebreakResults,
        });
        await this.ctx.storage.setAlarm(deadline);
        return { ok: true };
      }

      case "close":
        if (progress.phase === "closed") return { ok: true };
        if (progress.phase !== "question") return fail("出題中ではありません");
        this.saveProgress({ ...progress, phase: "closed" });
        await this.ctx.storage.deleteAlarm();
        return { ok: true };

      case "reveal":
        if (progress.phase === "reveal") return { ok: true };
        if (progress.phase !== "closed") return fail("締め切ってから正解発表してください");
        if (progress.tiebreak) {
          const { number, groups } = progress.tiebreak;
          const targets = groups.flatMap((group) => group.participantIds);
          this.saveProgress({
            ...progress,
            phase: "reveal",
            revealedAt: Date.now(),
            tiebreakResults: [...(progress.tiebreakResults ?? []), { number, targets }],
          });
          return { ok: true };
        }
        this.saveProgress({
          ...progress,
          phase: "reveal",
          revealedAt: Date.now(),
          revealed: [...new Set([...progress.revealed, progress.number!])],
          // 得点が変わるので、それまでの同点決勝の結果は使わない
          tiebreakResults: [],
        });
        return { ok: true };

      case "ranking":
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        this.saveProgress({ ...progress, phase: "ranking", number: null, tiebreak: null });
        return { ok: true };

      case "idle":
        this.saveProgress({ ...progress, phase: "idle", number: null, tiebreak: null });
        await this.ctx.storage.deleteAlarm();
        return { ok: true };

      case "resetAnswers":
      case "resetAll":
        this.deleteRecords(command.type === "resetAll");
        // 通し番号は戻さない（リセット前の回答が送り直されても受け付けないように）
        this.saveProgress({ ...INITIAL_PROGRESS, round: progress.round });
        await this.ctx.storage.deleteAlarm();
        return { ok: true };
    }
  }

  private record(participantId: string | null, input: AnswerInput): AnswerResult | null {
    const { answerId, round } = input;
    const guess = input.value !== undefined;
    const sent = input.value ?? input.choice;
    const tables = guess ? GUESS_TABLES : CHOICE_TABLES;
    const reply = (status: AnswerStatus, recorded: number | null): AnswerResult => ({
      answerId,
      round,
      status,
      ...(guess ? { choice: null, value: recorded } : { choice: recorded }),
    });

    const data = this.data();
    if (participantId === null || !data.participants.has(participantId)) {
      return reply("unknown", null);
    }

    const progress = this.progress();
    const number = guess ? (progress.tiebreak?.number ?? null) : progress.number;
    const byQuestion = guess ? data.guesses : data.answers;
    const current =
      number !== null && progress.round === round
        ? (byQuestion.get(number)?.get(participantId) ?? null)
        : null;

    // 記録済みのIDは、締め切り後に届いても記録した結果を返す（返事だけが失われた場合）
    const seen = this.ctx.storage.sql
      .exec<{ round: number; value: number }>(
        `SELECT round, ${tables.column} AS value FROM ${tables.ids}
         WHERE participant_id = ? AND answer_id = ?`,
        participantId,
        answerId,
      )
      .toArray()[0];
    if (seen?.round === round) return reply("accepted", current ?? seen.value);

    const config = this.config();
    if (progress.phase !== "question" || progress.round !== round || !config) {
      return reply("closed", current);
    }
    // 今の出題と種類の違う回答（選択の問題に数値、など）
    if (number === null) return null;
    if (guess) {
      const target = progress.tiebreak!.groups.some((group) =>
        group.participantIds.includes(participantId),
      );
      if (!target) return reply("ineligible", null);
    } else if (input.choice! > config.questions[number - 1]!.choices.length) {
      return null;
    }
    if (current !== null && !config.allowChange) return reply("already", current);

    const now = Date.now();
    const { sql } = this.ctx.storage;
    sql.exec(
      `INSERT OR REPLACE INTO ${tables.answers} (participant_id, question, ${tables.column}, received_at)
       VALUES (?, ?, ?, ?)`,
      participantId,
      number,
      sent,
      now,
    );
    sql.exec(
      `INSERT OR REPLACE INTO ${tables.ids} (participant_id, answer_id, question, round, ${tables.column})
       VALUES (?, ?, ?, ?, ?)`,
      participantId,
      answerId,
      number,
      round,
      sent,
    );
    let byParticipant = byQuestion.get(number);
    if (!byParticipant) byQuestion.set(number, (byParticipant = new Map()));
    byParticipant.set(participantId, sent!);
    this.saveProgress({ ...progress, lastAnswerAt: now });
    this.liveCounts.request();
    return reply("accepted", sent!);
  }

  private standings(config: EventConfig, progress: Progress): Standings {
    const data = this.data();
    return computeStandings({
      config,
      questions: config.questions,
      revealed: progress.revealed,
      participants: [...data.participants.values()],
      answers: [...data.answers].flatMap(([question, byParticipant]) =>
        [...byParticipant].map(([participantId, choice]) => ({ participantId, question, choice })),
      ),
      tiebreaks: (progress.tiebreakResults ?? []).map(({ number, targets }) => ({
        targets,
        answer: config.tiebreakQuestions[number - 1]!.answer,
        guesses: data.guesses.get(number) ?? new Map(),
      })),
    });
  }

  private snapshot(): Snapshot {
    const config = this.config();
    const progress = this.progress();
    const data = this.data();
    const connections: Record<Role, number> = { player: 0, screen: 0, admin: 0 };
    for (const ws of this.openSockets()) {
      const { role, ready, preview } = ws.deserializeAttachment() as Attachment;
      if (ready && !preview) connections[role] += 1;
    }

    return {
      now: Date.now(),
      config,
      ended: this.ended(),
      progress,
      participants: data.participants,
      answers: (progress.number !== null && data.answers.get(progress.number)) || new Map(),
      guesses: (progress.tiebreak && data.guesses.get(progress.tiebreak.number)) || new Map(),
      answeredByQuestion: new Map(
        [...data.answers].map(([number, byParticipant]) => [number, byParticipant.size]),
      ),
      standings: config ? this.standings(config, progress) : EMPTY_STANDINGS,
      connections,
    };
  }

  /**
   * 鍵を送らない司会ソケットがたまらないように、古いものから閉じて新しい1本の空きを作る。
   * 新しい接続を断る方式にすると、第三者が枠を埋めて本物の司会を締め出せる。
   */
  private closeStalePendingAdmins(): void {
    const pending = this.openSockets()
      .map((ws) => ({ ws, ...(ws.deserializeAttachment() as Attachment) }))
      .filter(({ role, ready }) => role === "admin" && !ready)
      .sort((a, b) => a.connectedAt - b.connectedAt);
    const excess = pending.length - MAX_PENDING_ADMIN_SOCKETS + 1;
    for (const { ws } of pending.slice(0, Math.max(0, excess))) ws.close(1008, "auth timeout");
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private broadcast(roles: Role[] = ["player", "screen", "admin"]): void {
    const targets = this.openSockets()
      .map((ws) => ({ ws, ...(ws.deserializeAttachment() as Attachment) }))
      .filter(({ ready, role }) => ready && roles.includes(role));
    if (targets.length === 0) return;

    const snapshot = this.snapshot();
    for (const { ws, role, participantId } of targets) {
      this.send(ws, { type: "state", state: buildState(snapshot, role, participantId) });
    }
  }

  private sendState(ws: WebSocket): void {
    const { role, participantId } = ws.deserializeAttachment() as Attachment;
    this.send(ws, { type: "state", state: buildState(this.snapshot(), role, participantId) });
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 切れたソケット。端末側が接続し直して状態を受け取る
    }
  }
}
