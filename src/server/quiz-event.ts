import { DurableObject } from "cloudflare:workers";
import { isSharedAnswer, parseConfig, TIEBREAK_SECONDS, type EventConfig, leadMs } from "../shared/config";
import {
  CLOSE_NOT_FOUND,
  CLOSE_UNAUTHORIZED,
  DEFAULT_THEME,
  isThemeId,
  MAX_IMAGE_BYTES,
  type AdminCommand,
  type CutCandidate,
  type AnswerInput,
  type AnswerTiming,
  type AnswerResult,
  type AnswerStatus,
  type ApiResult,
  type ConfigResponse,
  type EventState,
  type EventSummaryData,
  type ExportKind,
  type ImageUploadResult,
  type PlayersResult,
  type PlayerState,
  type Role,
  type SoundOn,
  type ServerMessage,
  type ThemeId,
  type AccessKind,
} from "../shared/protocol";
import {
  accessKeyHash,
  isAdminKey,
  isValidAccessKey,
  newAccessPass,
  sha256,
  type StoredAccessKey,
} from "./auth";
import { DeniedCap } from "./denied-cap";
import { buildCsv } from "./export";
import { answerTime } from "./answer-time";
import { isRole, parseAnswer, parseParticipantId } from "./input";
import {
  recover,
  register,
  type JoinResponse,
  type RegisterInput,
} from "./participants";
import { cutCounts } from "../shared/cut";
import { nextQuestionNumber } from "../shared/next";
import { nextOrderShown, normalizeCode, pickKind } from "../shared/picks";
import {
  computeStandings,
  EMPTY_STANDINGS,
  sectionScores,
  survivedCut,
  type RankGroup,
  type Standings,
} from "./scoring";
import { Throttle } from "./throttle";
import { recordAccess } from "./access-log";
import {
  buildPlayers,
  buildState,
  inTiebreak,
  type Participant,
  type Paused,
  type Progress,
  type Snapshot,
} from "./views";

/** 回答数などの更新を送る間隔の下限 */
const COUNTS_INTERVAL_MS = 500;
/** 待機中の参加者へ、参加者数の更新を送る間隔の下限 */
const LOBBY_INTERVAL_MS = 3000;
/** 管理キーの照合が済んでいない司会ソケットを、同時に持てる数 */
const MAX_PENDING_ADMIN_SOCKETS = 5;
/** アクセスキーの失敗を数える時間と、1つのIPがその間に失敗できる回数 */
const ACCESS_FAILURE_WINDOW_MS = 60_000;
const MAX_ACCESS_FAILURES = 10;
/** 1つの大会に保存できる画像の枚数。200問×4枚に、差し替えた分の余裕を足した */
const MAX_IMAGES = 1500;

/**
 * ランキング・待機へ切り替えるときに覚えておく、戻す先の問題。
 * 締め切り・正解発表のときだけ作り、ランキング↔待機の行き来では前の値を引き継ぐ
 */
function pausedOf(progress: Progress): Paused | null {
  if (progress.phase === "closed" || progress.phase === "reveal") {
    return { phase: progress.phase, number: progress.number, tiebreak: progress.tiebreak ?? null };
  }
  return progress.paused ?? null;
}

type SavedTiebreak = { number: number; groups: (RankGroup | { rank: number; participantIds: string[] })[] };

/**
 * 同点の組の`ids`は、以前の版では`participantIds`という名前で保存していた（#82で改名）。
 * 同点決勝の最中に版を上げても下げても読めるように、読むときは両方を受け、書くときは両方を書く
 */
function readTiebreak(saved: SavedTiebreak | null | undefined): { number: number; groups: RankGroup[] } | null {
  if (!saved) return null;
  return {
    number: saved.number,
    groups: saved.groups.map((group) => ({
      rank: group.rank,
      ids: "ids" in group ? group.ids : group.participantIds,
    })),
  };
}

function writeTiebreak(tiebreak: Progress["tiebreak"]): SavedTiebreak | null | undefined {
  if (!tiebreak) return tiebreak;
  return {
    number: tiebreak.number,
    groups: tiebreak.groups.map((group) => ({ ...group, participantIds: group.ids })),
  };
}

export type AccessResult = "ok" | "denied" | "limited" | "not_found";
const hashIp = (ip: string) => sha256(`ip:${ip}`);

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
  /** アクセスの記録に使う大会ID */
  eventId?: string;
  role: Role;
  /** `hello`・`auth`が済んでいて、状態を送ってよい */
  ready: boolean;
  participantId: string | null;
  connectedAt: number;
  /** 司会画面の小窓。状態は配るが、接続中のスクリーンには数えない */
  preview?: boolean;
  /** 司会のみ。アクセスキーの失敗をIPごとに数える */
  ipHash?: string;
  /** 司会のみ。管理キーではなくアクセスキーで入った */
  viaAccessKey?: boolean;
  /** 参加者のみ。`hello`に画面の世代が無い（古いファイルのまま動いている） */
  outdatedClient?: boolean;
  /** スクリーン（小窓を除く）と司会のみ。効果音を鳴らしている */
  sound?: boolean;
}

/** SQLiteの内容の写し。配信のたびに全行を読まないためのもので、休止で消えたら読み直す */
interface Data {
  participants: Map<string, Participant>;
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>;
  /** 問題の番号 → 参加者ID → 回答時間（ミリ秒）。記録より前の回答は無い */
  times: Map<number, Map<string, number>>;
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

/** 作成されていない大会への操作を断るときの文言（HTTPは404） */
export const NOT_FOUND_MESSAGE = "大会がありません";
const notFound = (): JoinResponse => ({
  status: 404,
  body: { ok: false, error: NOT_FOUND_MESSAGE },
});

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
  /** 司会のWebSocketの認証の失敗を記録する回数の上限 */
  private readonly deniedCap = new DeniedCap();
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
      -- アクセスキーの失敗。総当たりを防ぐために直近1分だけを数える
      CREATE TABLE IF NOT EXISTS access_failures (
        ip_hash TEXT NOT NULL,
        failed_at INTEGER NOT NULL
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
      -- 選択肢の画像。設定にはIDだけを持つ
      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        data BLOB NOT NULL
      );
    `);
    // 回答時間（出題から押した瞬間までのミリ秒）。列の追加なので、前の版は無視して読み書きできる
    const columns = ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(answers)")
      .toArray()
      .map(({ name }) => name);
    if (!columns.includes("elapsed_ms")) ctx.storage.sql.exec("ALTER TABLE answers ADD COLUMN elapsed_ms INTEGER");
  }

  // ---- Workerから呼ぶ操作（RPC） ----
  // 作成されていない大会では何も保存せず、`null`などを返して断る

  /** この大会を作成済みにする。IDが使用済みなら`false`。 */
  create(): boolean {
    if (this.exists()) return false;
    this.ctx.storage.kv.put("created", true);
    this.ctx.storage.kv.put("createdAt", Date.now());
    return true;
  }

  /** 大会の台帳に載せる要約。作成されていなければ`null` */
  summary(): EventSummaryData | null {
    if (!this.exists()) return null;
    const config = this.config();
    const progress = this.progress();
    return {
      createdAt: this.ctx.storage.kv.get<number>("createdAt") ?? null,
      title: config?.title ?? null,
      mode: config?.mode ?? null,
      questions: config?.questions.length ?? 0,
      asked: progress.asked.length,
      participants: this.data().participants.size,
      phase: progress.phase,
      ended: this.ended(),
    };
  }

  /** アクセスキーを決める・変える。古いキーで入っている司会の接続は閉じる。 */
  async setAccessKey(key: string): Promise<true | null> {
    if (!this.exists()) return null;
    const salt = crypto.randomUUID();
    const hash = await accessKeyHash(salt, key);
    this.ctx.storage.kv.put("accessKey", {
      salt,
      hash,
      pass: newAccessPass(),
    } satisfies StoredAccessKey);
    for (const ws of this.openSockets()) {
      if (!(ws.deserializeAttachment() as Attachment).viaAccessKey) continue;
      this.send(ws, { type: "error", code: "unauthorized" });
      ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
    }
    this.broadcast(["admin"]);
    return true;
  }

  async checkAccessKey(key: string, ip: string): Promise<AccessResult> {
    return this.verifyAccessKey(key, await hashIp(ip));
  }

  /** `eventId`はアクセスの記録用（大会のDurable Objectは自分の大会IDを知らない） */
  async register(input: RegisterInput, eventId?: string): Promise<JoinResponse> {
    if (!this.exists()) return notFound();
    if (this.ended()) return ended();
    return register(
      this.ctx.storage.sql,
      input,
      () => this.config(),
      (participant) => {
        // 登録の送り直しは追加にならないので、ここで数えれば二重にならない
        if (eventId !== undefined) this.countAccess(eventId, "join");
        return this.addParticipant(participant);
      },
    );
  }

  async recover(input: { nickname: string; code: string; ip: string }): Promise<JoinResponse> {
    if (!this.exists()) return notFound();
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

  uploadConfig(input: unknown): ApiResult | null {
    if (!this.exists()) return null;
    const parsed = parseConfig(input);
    if (!parsed.ok) return fail("設定に誤りがあります", parsed.errors);

    // 別の大会の設定や、データを削除する前の下書きには、ここに無い画像のIDが残っている。
    // そのまま保存すると、画像だけの選択肢が空になる
    const missing = this.missingImages(parsed.config);
    if (missing.length > 0) return fail("設定に誤りがあります", missing);

    const blocked = this.configBlocked();
    if (blocked) return fail(blocked);
    const progress = this.progress();
    // 登録済みの参加者が、チームなしや無いチームの所属にならないようにする
    const { mode, teams } = parsed.config;
    const allowed: (string | null)[] = mode === "team" ? teams.map((team) => team.code) : [null];
    const participants = [...this.data().participants.values()];
    if (participants.some((participant) => !allowed.includes(participant.teamCode))) {
      return fail("参加者の所属が新しいチーム設定と合いません。全体をリセットしてから、設定を変えてください");
    }

    this.ctx.storage.kv.put("config", storedConfig(parsed.config));
    this.ctx.storage.kv.delete("ended");
    this.saveProgress({ ...INITIAL_PROGRESS, round: progress.round });
    this.broadcast();
    return { ok: true };
  }

  /**
   * 選択肢の画像を保存する。IDは推測できない乱数にする
   * （配信はキー無しなので、推測できると出題前の画像が見える）。
   */
  addImage(data: ArrayBuffer): ImageUploadResult | null {
    if (!this.exists()) return null;
    const head = new Uint8Array(data, 0, Math.min(3, data.byteLength));
    // 画面での縮小と形式の変換は強制できないので、ここでも確かめる
    if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
      return { ok: false, error: "画像はJPEGにしてください" };
    }
    if (data.byteLength > MAX_IMAGE_BYTES) return { ok: false, error: "画像が大きすぎます" };
    const { sql } = this.ctx.storage;
    const { n } = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM images").one();
    if (n >= MAX_IMAGES) return { ok: false, error: "この大会に保存できる画像の上限です" };
    const id = crypto.randomUUID().replaceAll("-", "");
    sql.exec("INSERT INTO images (id, data) VALUES (?, ?)", id, data);
    return { ok: true, id };
  }

  getImage(id: string): ArrayBuffer | null {
    const row = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer }>("SELECT data FROM images WHERE id = ?", id)
      .toArray()[0];
    return row?.data ?? null;
  }

  /** 保存してある設定（正解を含む）。司会の入力ページで直すために返す */
  getConfig(): ConfigResponse | null {
    if (!this.exists()) return null;
    if (this.expire()) this.broadcast();
    return { ok: true, config: this.config(), blocked: this.configBlocked() };
  }

  exportCsv(kind: ExportKind): { ok: true; csv: string } | { ok: false; error: string } | null {
    if (!this.exists()) return null;
    const { config, standings } = this.snapshot();
    if (!config) return { ok: false, error: "大会の設定が読み込まれていません" };
    if (kind === "ranking" && isSharedAnswer(config)) {
      return { ok: false, error: "1チーム1回答の大会には個人の順位がありません（チームの順位を使ってください）" };
    }
    const { participants, answers, times, guesses } = this.data();
    const csv = buildCsv(kind, {
      config,
      standings,
      participants: [...participants.values()],
      answers,
      times,
      guesses,
    });
    return { ok: true, csv };
  }

  /** 参加者の一覧と、発表済みの問題への回答 */
  players(): PlayersResult | null {
    if (!this.exists()) return null;
    const { answers, times } = this.data();
    return buildPlayers(this.snapshot(), answers, times);
  }

  /**
   * 大会のデータ（設定・参加者・回答）を丸ごと消し、「終了」の印だけを残す。
   * テーブルはコンストラクタでしか作らないため、`deleteAll()`は使わず行を消す。
   */
  async deleteData(): Promise<ApiResult | null> {
    // 無いIDに「終了」の印を付けると、作成済みの大会になってしまう
    if (!this.exists()) return null;
    this.deleteRecords(true);
    this.ctx.storage.sql.exec("DELETE FROM images");
    this.ctx.storage.kv.delete("config");
    this.ctx.storage.kv.put("ended", true);
    // 通し番号は戻さない（削除前の回答が送り直されても受け付けないように）
    this.saveProgress({ ...INITIAL_PROGRESS, round: this.progress().round });
    await this.ctx.storage.deleteAlarm();
    this.broadcast();
    return { ok: true };
  }

  async command(command: AdminCommand): Promise<ApiResult | null> {
    if (!this.exists()) return null;
    const expired = this.expire();
    const result = await this.apply(command);
    // 操作が失敗しても、締め切った場合は配る（後のアラームでは配られない）
    if (result.ok || expired) this.broadcast();
    return result;
  }

  getState(role: Role, participantId: string | null, viaAccessKey = false): EventState | null {
    if (!this.exists()) return null;
    if (this.expire()) this.broadcast();
    return buildState(this.snapshot(), role, participantId, viaAccessKey);
  }

  /** 回答を受け付ける。今の問題に無い選択肢なら`null`、大会が無ければ`"not_found"`。 */
  answer(participantId: string | null, input: AnswerInput & AnswerTiming): AnswerResult | "not_found" | null {
    if (!this.exists()) return "not_found";
    const expired = this.expire();
    const result = this.record(participantId, input);
    if (expired) this.broadcast();
    return result;
  }

  // ---- WebSocket ----

  override async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams: params } = new URL(request.url);
    // Workerが渡すパスは`/api/events/<大会ID>/ws`。アクセスの記録に使う
    const eventId = pathname.split("/")[3] ?? "";
    const role = params.get("role") ?? "player";
    if (!isRole(role)) return new Response("invalid role", { status: 400 });

    // 下の`exists`の確認と受け付けの間に挟まないように、先に求める
    const ipHash =
      role === "admin"
        ? await hashIp(request.headers.get("CF-Connecting-IP") ?? "unknown")
        : undefined;
    const exists = this.exists();
    if (exists && role === "admin") this.closeStalePendingAdmins();

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    // スクリーンは公開情報だけなので、すぐ送る
    const ready = exists && role === "screen";
    const preview = role === "screen" && params.get("preview") === "1";
    server.serializeAttachment({
      eventId,
      role,
      ready,
      participantId: null,
      connectedAt: Date.now(),
      preview,
      ipHash,
    } satisfies Attachment);
    // 司会は認証できてから数える。司会画面の小窓（preview）はスクリーンの接続に数えない
    if (exists && role !== "admin" && !preview) this.countAccess(eventId, role);
    // HTTPのエラーで断ると画面は理由が分からず再接続を繰り返すので、つないでから閉じる
    if (!exists) {
      this.send(server, { type: "error", code: "not_found" });
      server.close(CLOSE_NOT_FOUND, "not found");
    } else if (ready) {
      this.sendState(server);
      this.liveCounts.request();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // 閉じる前に届いた`hello`などは扱わない
    if (!this.exists()) return;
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
      const outdatedClient = typeof data.client !== "number";
      ws.serializeAttachment({ ...attachment, ready: true, participantId, outdatedClient });
      if (this.expire()) this.broadcast();
      else this.sendState(ws);
      this.liveCounts.request();
      return;
    }

    if (data.type === "auth" && attachment.role === "admin") {
      let viaAccessKey = false;
      if (!(await isAdminKey(this.env, data.key))) {
        const result = await this.verifyAccessKey(data.key, attachment.ipHash ?? "");
        if (result === "limited") {
          // 認証の失敗にすると画面が保存したキーを消すので、つなぎ直させる
          ws.close(1013, "try again later");
          return;
        }
        if (result !== "ok") {
          if (data.key && this.deniedCap.allow(attachment.ipHash ?? "")) {
            this.countAccess(attachment.eventId, "auth_failed");
          }
          this.send(ws, { type: "error", code: "unauthorized" });
          ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
          return;
        }
        viaAccessKey = true;
      }
      // 認証を待つ間に届いた`sound`を消さないように、読み直してから書く
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), ready: true, viaAccessKey });
      this.countAccess(attachment.eventId, "admin");
      if (this.expire()) this.broadcast();
      else this.sendState(ws);
      this.liveCounts.request();
      return;
    }

    if (
      data.type === "sound" &&
      typeof data.on === "boolean" &&
      attachment.ready &&
      (attachment.role === "admin" || (attachment.role === "screen" && !attachment.preview))
    ) {
      if (!!attachment.sound !== data.on) {
        ws.serializeAttachment({ ...attachment, sound: data.on });
        this.broadcast(["admin"]);
      }
      return;
    }

    if (data.type === "answer" && attachment.role === "player" && attachment.ready) {
      const input = parseAnswer(data);
      const result = input && this.answer(attachment.participantId, input);
      if (result && result !== "not_found") {
        this.send(ws, { type: "answerResult", result });
        return;
      }
      // 複数選択・順番選択を1つ選ぶ問題として出した古い画面の回答。返事が無いと送り直し続けて固まる
      // （HTTPは400で画面が送り直しをやめる）
      if (input && result === null && this.isSingleForPick(input.choice)) {
        const { answerId, round } = input;
        this.send(ws, { type: "answerResult", result: { answerId, round, status: "unknown", choice: null } });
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
    const saved = this.ctx.storage.kv.get<Partial<EventConfig>>("config");
    // 項目を足す前に保存した設定は、足した項目を初期値で補う
    return saved ? ({ teamJoin: "url", screenQr: true, showAnswerTime: false, ...saved } as EventConfig) : null;
  }

  /** 設定が指していて、この大会に無い画像。`parseConfig`の誤りと同じ形で返す */
  private missingImages({ questions }: EventConfig): string[] {
    const saved = new Set(
      this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM images")
        .toArray()
        .map((row) => row.id),
    );
    return questions.flatMap((question, at) =>
      (question.images ?? []).flatMap((id, index) =>
        id && !saved.has(id)
          ? [`questions[${at + 1}].choices[${index + 1}]: 画像がこの大会にありません。選び直してください`]
          : [],
      ),
    );
  }

  /** 今は設定を変えられない理由。変えられるなら`null` */
  private configBlocked(): string | null {
    if (this.progress().phase !== "idle") return "待機中にしてから、設定を変えてください";
    const { answers, guesses } = this.data();
    return answers.size > 0 || guesses.size > 0
      ? "回答が残っています。回答をリセットしてから、設定を変えてください"
      : null;
  }

  private theme(): ThemeId {
    const saved = this.ctx.storage.kv.get<unknown>("theme");
    return isThemeId(saved) ? saved : DEFAULT_THEME;
  }

  private ended(): boolean {
    return this.ctx.storage.kv.get<boolean>("ended") === true;
  }

  /** 作成の印が無くても、設定のある大会とデータを削除した大会は作成済み（印を付ける前からの大会） */
  private exists(): boolean {
    return (
      this.ctx.storage.kv.get<boolean>("created") === true || this.config() !== null || this.ended()
    );
  }

  /** 応答を待たせずに数える。版の更新をまたいだ接続は大会IDを持たないので数えない */
  private countAccess(eventId: string | undefined, kind: AccessKind): void {
    if (eventId) this.ctx.waitUntil(recordAccess(this.env, eventId, kind));
  }

  private async verifyAccessKey(key: unknown, ipHash: string): Promise<AccessResult> {
    if (!this.exists()) return "not_found";
    const stored = this.ctx.storage.kv.get<StoredAccessKey>("accessKey");
    if (!stored) return "denied";
    // 入れた後の操作は通行証で通す。同じIPの他人が間違え続けても止まらないように、回数の制限より先に見る
    if (key === stored.pass) return "ok";
    if (!isValidAccessKey(key)) return "denied";
    const hash = await accessKeyHash(stored.salt, key);
    // ここから下はawaitを挟まない（同時の試行が上限をすり抜けないように）

    const { sql, kv } = this.ctx.storage;
    const now = Date.now();
    sql.exec("DELETE FROM access_failures WHERE failed_at <= ?", now - ACCESS_FAILURE_WINDOW_MS);
    const { n } = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_failures WHERE ip_hash = ?", ipHash)
      .one();
    if (n >= MAX_ACCESS_FAILURES) return "limited";
    if (kv.get<StoredAccessKey>("accessKey")?.hash === hash) return "ok";
    sql.exec("INSERT INTO access_failures (ip_hash, failed_at) VALUES (?, ?)", ipHash, now);
    return "denied";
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
      sql.exec("DELETE FROM access_failures");
    }
    this.cache = null;
  }

  private progress(): Progress {
    const saved = this.ctx.storage.kv.get<Progress>("progress");
    if (!saved) return INITIAL_PROGRESS;
    return {
      ...saved,
      tiebreak: readTiebreak(saved.tiebreak),
      ...(saved.paused ? { paused: { ...saved.paused, tiebreak: readTiebreak(saved.paused.tiebreak) } } : {}),
    };
  }

  private saveProgress(progress: Progress): void {
    this.ctx.storage.kv.put("progress", {
      ...progress,
      tiebreak: writeTiebreak(progress.tiebreak),
      ...(progress.paused
        ? { paused: { ...progress.paused, tiebreak: writeTiebreak(progress.paused.tiebreak) } }
        : {}),
    });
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

    const times: Data["times"] = new Map();
    for (const row of sql.exec<{ participant_id: string; question: number; elapsed_ms: number }>(
      "SELECT participant_id, question, elapsed_ms FROM answers WHERE elapsed_ms IS NOT NULL",
    )) {
      let byParticipant = times.get(row.question);
      if (!byParticipant) times.set(row.question, (byParticipant = new Map()));
      byParticipant.set(row.participant_id, row.elapsed_ms);
    }

    return (this.cache = {
      participants,
      answers: read(CHOICE_TABLES),
      times,
      guesses: read(GUESS_TABLES),
    });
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
    // 操作説明・足切りの結果・問題だけの表示の印は、どの操作でも外す（映す操作だけが付け直す）
    const { intro: _intro, cutShown: _cutShown, ready, ...progress } = this.progress();
    const { sql } = this.ctx.storage;

    switch (command.type) {
      case "open":
      case "ready":
      case "start": {
        if (!config) return fail("大会の設定が読み込まれていません");
        if (command.type === "start") {
          // 返事が届かず押し直したときは、始まっていればそのままにする
          if (progress.phase === "question" && progress.number === command.number) return { ok: true };
          // 別の司会が問題を替えた後に遅れて届いた操作で、違う問題を始めない
          if (ready !== command.number) return fail("この問題はいま出していません。画面の状態を確かめてください");
        }
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");

        const cutAfter = progress.cuts?.at(-1)?.after ?? 0;
        const number = command.number ?? nextQuestionNumber(config.questions.length, progress.asked, cutAfter);
        // 番号なしの`open`を送るのは、先出しより前の版から開いたままの司会画面。その画面は「出した最大の番号の次」を
        // 表示しているので、番号が食い違うときは始めない（表示と違う問題で受付が始まると戻せない）
        if (command.type === "open" && command.number === undefined && number !== Math.max(0, ...progress.asked) + 1) {
          if (number !== null) return fail("表示と違う問題が始まるため、出題しませんでした。司会画面を読み込み直してください");
        }
        const question = number === null ? undefined : config.questions[number - 1];
        if (number === null || !question) {
          return fail(command.number === undefined ? "次の問題はありません" : "その番号の問題はありません");
        }
        // 出し直すとセクションの得点が変わり、発表した脱落と合わなくなる
        if (cutAfter >= number) {
          return fail("足切りを発表したセクションの問題です。先に「脱落を取り消す」を押してください");
        }

        if (command.type === "ready") {
          // 回答は消さない（出し直しでも、始めるまでは取りやめられる）
          this.saveProgress({
            ...progress,
            phase: "idle",
            number: null,
            tiebreak: null,
            paused: pausedOf(progress),
            ready: number,
          });
          return { ok: true };
        }

        // 出し直しは、その問題の回答を消してやり直す
        sql.exec("DELETE FROM answers WHERE question = ?", number);
        sql.exec("DELETE FROM answer_ids WHERE question = ?", number);
        this.cache = null;

        const now = Date.now();
        const deadline = now + leadMs(question.seconds) + (question.seconds + config.graceSeconds) * 1000;
        this.saveProgress({
          ...progress,
          phase: "question",
          paused: null,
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
        if (config.tiebreak.type === "none") return fail("同点決勝を行わない設定です");
        if (config.tiebreak.type !== "numeric") return fail("同点は回答時間で決める設定です");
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
        const deadline = now + leadMs(seconds) + (seconds + config.graceSeconds) * 1000;
        this.saveProgress({
          ...progress,
          phase: "question",
          paused: null,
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
          const targets = groups.flatMap((group) => group.ids);
          this.saveProgress({
            ...progress,
            phase: "reveal",
            revealedAt: Date.now(),
            highlightedAt: null,
            tiebreakResults: [...(progress.tiebreakResults ?? []), { number, targets }],
          });
          return { ok: true };
        }
        this.saveProgress({
          ...progress,
          phase: "reveal",
          revealedAt: Date.now(),
          highlightedAt: null,
          orderShown: 0,
          revealed: [...new Set([...progress.revealed, progress.number!])],
          // 得点が変わるので、それまでの同点決勝の結果は使わない
          tiebreakResults: [],
        });
        return { ok: true };

      case "highlight": {
        if (progress.phase !== "reveal") return fail("正解発表の間だけ使えます");
        // 順番選択は大会の設定によらず、押すたびに次の位置を出す（`shown`が古い操作は何もしない）。全部を出した時刻で強調する
        const question = progress.tiebreak || progress.number === null ? undefined : config?.questions[progress.number - 1];
        if (question && pickKind(question) === "order") {
          const count = question.choices.length;
          const shown = progress.orderShown ?? 0;
          if (shown >= count || (command.shown !== undefined && command.shown !== shown)) return { ok: true };
          const next = nextOrderShown(shown, count);
          this.saveProgress({ ...progress, orderShown: next, ...(next >= count ? { highlightedAt: Date.now() } : {}) });
          return { ok: true };
        }
        // 自動で強調する大会と、押した後の押し直しは何もしない（時刻を後ろへずらさない）
        if (config?.revealHighlight !== "manual" || progress.highlightedAt) return { ok: true };
        this.saveProgress({ ...progress, highlightedAt: Date.now() });
        return { ok: true };
      }

      case "ranking":
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        this.saveProgress({
          ...progress,
          phase: "ranking",
          number: null,
          tiebreak: null,
          paused: pausedOf(progress),
        });
        return { ok: true };

      case "idle":
        // 出題中の待機は中止なので、戻す先を残さない
        this.saveProgress({
          ...progress,
          phase: "idle",
          number: null,
          tiebreak: null,
          paused: progress.phase === "question" ? null : pausedOf(progress),
        });
        await this.ctx.storage.deleteAlarm();
        return { ok: true };

      case "intro":
        if (!config) return fail("大会の設定が読み込まれていません");
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        // 待機と同じく、締め切り・正解発表から移ったときは`resume`で戻せるようにする
        this.saveProgress({
          ...progress,
          phase: "idle",
          number: null,
          tiebreak: null,
          paused: pausedOf(progress),
          intro: true,
        });
        return { ok: true };

      case "resume": {
        const paused = progress.paused;
        if (progress.phase !== "ranking" && progress.phase !== "idle") {
          return fail("ランキングか待機の間だけ使えます");
        }
        if (!paused) return fail("戻せる問題がありません");
        this.saveProgress({ ...progress, ...paused, paused: null });
        return { ok: true };
      }

      case "cut": {
        if (!config) return fail("大会の設定が読み込まれていません");
        if (config.mode !== "individual") return fail("足切りは個人戦だけです");
        const candidate = this.cutCandidate(config, progress);
        // 古い画面からの押し直しで、別の区切りを落とさない
        if (!candidate || candidate.to !== command.after) {
          return fail("この区切りでは足切りできません。画面の状態を確かめてください");
        }
        const scores = this.sectionScoresOf(config, progress, candidate.from, candidate.to);
        const { minScore, survivors } = cutCounts(Object.values(scores), command.rule);
        if (survivors === 0) return fail("勝ち残る人がいません。条件を変えてください");
        this.saveProgress({
          ...progress,
          phase: "idle",
          number: null,
          tiebreak: null,
          paused: pausedOf(progress),
          cuts: [...(progress.cuts ?? []), { after: command.after, rule: command.rule, minScore, scores }],
          cutShown: true,
          // 順位の並びが変わるので、それまでの同点決勝の結果は使わない
          tiebreakResults: [],
        });
        return { ok: true };
      }

      case "uncut": {
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        const cuts = progress.cuts ?? [];
        if (cuts.length === 0 || cuts.length !== command.section) {
          return fail("取り消せる足切りがありません。画面の状態を確かめてください");
        }
        this.saveProgress({ ...progress, cuts: cuts.slice(0, -1), tiebreakResults: [] });
        return { ok: true };
      }

      case "showCut":
        if (progress.phase === "question") return fail("出題中です。先に締め切ってください");
        if (!progress.cuts?.length) return fail("発表した足切りがありません");
        this.saveProgress({
          ...progress,
          phase: "idle",
          number: null,
          tiebreak: null,
          paused: pausedOf(progress),
          cutShown: true,
        });
        return { ok: true };

      case "theme":
        // 既定は保存しない（前の版へ戻したときと同じ見た目になるように）
        if (command.theme === DEFAULT_THEME) this.ctx.storage.kv.delete("theme");
        else this.ctx.storage.kv.put("theme", command.theme);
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

  private record(participantId: string | null, input: AnswerInput & AnswerTiming): AnswerResult | null {
    const { answerId, round } = input;
    const guess = input.value !== undefined;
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
    const config = this.config();
    const number = guess ? (progress.tiebreak?.number ?? null) : progress.number;
    const byQuestion = guess ? data.guesses : data.answers;
    // 1チーム1回答と、チーム戦の同点決勝（予想はチームで1つ）では、チームの誰かの行がチームの回答。
    // 上書きで他の人の行は消える。記録済みかどうか・送り直しへの返事もチームの行で決める
    const me = data.participants.get(participantId)!;
    const teamCode = me.teamCode;
    const teammates =
      (guess ? config?.mode === "team" : isSharedAnswer(config))
        ? [...data.participants.values()]
            .filter((participant) => participant.teamCode === teamCode)
            .map(({ id }) => id)
        : [participantId];
    const recorded =
      number !== null && progress.round === round
        ? teammates
            .map((id) => byQuestion.get(number)?.get(id))
            .find((value) => value !== undefined)
        : undefined;
    const current = recorded ?? null;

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

    if (progress.phase !== "question" || progress.round !== round || !config) {
      return reply("closed", current);
    }
    // 今の出題と種類の違う回答（選択の問題に数値、など）
    if (number === null) return null;
    if (guess) {
      if (!inTiebreak(config, me, progress.tiebreak!.groups)) return reply("ineligible", null);
    } else if (progress.cuts?.length && !survivedCut(progress.cuts[progress.cuts.length - 1]!, participantId)) {
      // 足切りで脱落した人と、発表より後に登録した人
      return reply("ineligible", null);
    }
    // 回答の番号を確かめて整える（複数選択は小さい順に並べ直す）。今の問題に合わない回答は受け付けない
    const sent = guess ? input.value! : normalizeCode(config.questions[number - 1]!, input.choice!);
    if (sent === null) return null;
    if (current !== null && !config.allowChange) return reply("already", current);

    const now = Date.now();
    const { sql } = this.ctx.storage;
    if (guess) {
      sql.exec(
        `INSERT OR REPLACE INTO ${tables.answers} (participant_id, question, ${tables.column}, received_at)
         VALUES (?, ?, ?, ?)`,
        participantId,
        number,
        sent,
        now,
      );
    } else {
      const elapsed = answerTime(progress.startedAt, now, input);
      sql.exec(
        `INSERT OR REPLACE INTO answers (participant_id, question, choice, received_at, elapsed_ms)
         VALUES (?, ?, ?, ?, ?)`,
        participantId,
        number,
        sent,
        now,
        elapsed,
      );
      let times = data.times.get(number);
      if (!times) data.times.set(number, (times = new Map()));
      times.set(participantId, elapsed);
      for (const id of teammates) if (id !== participantId) times.delete(id);
    }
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
    // 1チーム1回答の上書き。チームの回答が1件だけになるように、他の人の行を消す
    for (const id of teammates) {
      if (id === participantId || !byParticipant.has(id)) continue;
      sql.exec(`DELETE FROM ${tables.answers} WHERE participant_id = ? AND question = ?`, id, number);
      byParticipant.delete(id);
    }
    byParticipant.set(participantId, sent!);
    this.saveProgress({ ...progress, lastAnswerAt: now });
    this.liveCounts.request();
    // 受付後は参加者へ状態を配らないが、1チーム1回答では同じチームの人にチームの回答を見せる
    if (teammates.length > 1) this.broadcastToPlayers(new Set(teammates));
    return reply("accepted", sent!);
  }

  private answerRows() {
    const data = this.data();
    return [...data.answers].flatMap(([question, byParticipant]) =>
      [...byParticipant].map(([participantId, choice]) => ({
        participantId,
        question,
        choice,
        elapsedMs: data.times.get(question)?.get(participantId) ?? null,
      })),
    );
  }

  /** いま勝ち残っている人の、第`from`問から第`to`問までの得点 */
  private sectionScoresOf(config: EventConfig, progress: Progress, from: number, to: number) {
    const last = progress.cuts?.at(-1);
    const ids = [...this.data().participants.keys()].filter((id) => !last || survivedCut(last, id));
    return sectionScores(
      { questions: config.questions, revealed: progress.revealed, answers: this.answerRows() },
      ids,
      from,
      to,
    );
  }

  /**
   * 今から足切りできる区切り。最後に正解を発表した問題までを1つのセクションにする。
   * 出題中・正解を出す前・同点決勝の間と、チーム戦ではできない
   */
  private cutCandidate(config: EventConfig, progress: Progress): CutCandidate | null {
    if (config.mode !== "individual" || progress.tiebreak || progress.paused?.tiebreak) return null;
    if (progress.phase === "question" || progress.phase === "closed" || progress.paused?.phase === "closed") {
      return null;
    }
    // 強調する前に待機・ランキングへ移っていても、正解はまだ出していない
    const revealing = progress.phase === "reveal" || progress.paused?.phase === "reveal";
    const shownAll =
      pickKind(config.questions[(progress.paused?.number ?? progress.number ?? 0) - 1] ?? { type: undefined }) !== "order" ||
      !!progress.highlightedAt;
    if (revealing && ((config.revealHighlight === "manual" && !progress.highlightedAt) || !shownAll)) return null;
    const cuts = progress.cuts ?? [];
    const from = (cuts.at(-1)?.after ?? 0) + 1;
    const to = Math.max(0, ...progress.revealed);
    if (to < from || to !== Math.max(0, ...progress.asked)) return null;
    const scores = Object.values(this.sectionScoresOf(config, progress, from, to));
    if (scores.length === 0) return null;
    const max = progress.revealed.reduce(
      (sum, number) => (number >= from && number <= to ? sum + (config.questions[number - 1]?.points ?? 0) : sum),
      0,
    );
    return { section: cuts.length + 1, from, to, max, scores, planned: config.questions[to - 1]?.cut ?? null };
  }

  private standings(config: EventConfig, progress: Progress): Standings {
    const data = this.data();
    return computeStandings({
      config,
      questions: config.questions,
      revealed: progress.revealed,
      participants: [...data.participants.values()],
      answers: this.answerRows(),
      cuts: progress.cuts,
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
    const soundOn: SoundOn = { screen: 0, admin: 0 };
    for (const ws of this.openSockets()) {
      const { role, ready, preview, sound } = ws.deserializeAttachment() as Attachment;
      if (!ready || preview) continue;
      connections[role] += 1;
      if (sound && role !== "player") soundOn[role] += 1;
    }

    return {
      now: Date.now(),
      config,
      ended: this.ended(),
      theme: this.theme(),
      progress,
      participants: data.participants,
      answers: (progress.number !== null && data.answers.get(progress.number)) || new Map(),
      times: (progress.number !== null && data.times.get(progress.number)) || new Map(),
      guesses: (progress.tiebreak && data.guesses.get(progress.tiebreak.number)) || new Map(),
      answeredByQuestion: new Map(
        [...data.answers].map(([number, byParticipant]) => [number, byParticipant.size]),
      ),
      standings: config ? this.standings(config, progress) : EMPTY_STANDINGS,
      cutting: config ? this.cutCandidate(config, progress) : null,
      connections,
      soundOn,
      accessPass: this.ctx.storage.kv.get<StoredAccessKey>("accessKey")?.pass ?? null,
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

  /** 指定した参加者の端末にだけ状態を送る */
  private broadcastToPlayers(participantIds: Set<string>): void {
    this.broadcast(["player"], (participantId) => participantIds.has(participantId ?? ""));
  }

  private broadcast(
    roles: Role[] = ["player", "screen", "admin"],
    only: (participantId: string | null) => boolean = () => true,
  ): void {
    const targets = this.openSockets()
      .map((ws) => ({ ws, ...(ws.deserializeAttachment() as Attachment) }))
      .filter(({ ready, role, participantId }) => ready && roles.includes(role) && only(participantId));
    if (targets.length === 0) return;

    const snapshot = this.snapshot();
    for (const target of targets) this.deliver(target.ws, target, snapshot);
  }

  /** 今の問題が複数選択・順番選択なのに、番号が1つだけか */
  private isSingleForPick(choice: number | undefined): boolean {
    const number = this.progress().number;
    const question = number === null ? undefined : this.config()?.questions[number - 1];
    return choice !== undefined && choice < 10 && !!question && pickKind(question) !== "single";
  }

  private sendState(ws: WebSocket): void {
    this.deliver(ws, ws.deserializeAttachment() as Attachment, this.snapshot());
  }

  private deliver(ws: WebSocket, attachment: Attachment, snapshot: Snapshot): void {
    const { role, participantId, viaAccessKey, outdatedClient } = attachment;
    const state = buildState(snapshot, role, participantId, viaAccessKey);
    // 司会には、受け取る端末自身を除いた数を送る
    if (state.role === "admin" && attachment.sound) {
      state.soundOn = { ...state.soundOn, admin: Math.max(0, state.soundOn.admin - 1) };
    }
    this.send(ws, { type: "state", state });
    if (outdatedClient && state.role === "player") this.reloadOutdated(ws, participantId, state);
  }

  /**
   * 古いファイルのままの参加者画面は、複数選択・順番選択を1つ選ぶ問題として出してしまう。
   * 画面は最初に受け取った版と違う版が届くと読み込み直すので（`outdated`）、版を変えた状態を続けて送る。
   * 読み込み直しても古いままの端末が繰り返さないように、1人につき1問1回だけにする
   */
  private reloadOutdated(ws: WebSocket, participantId: string | null, state: PlayerState): void {
    const number = state.standby?.pick
      ? state.standby.number
      : state.phase === "question" && state.question?.pick
        ? state.question.number
        : null;
    if (number === null || !state.me) return;
    const key = `reloaded:${participantId}`;
    if (this.ctx.storage.kv.get<number>(key) === number) return;
    this.ctx.storage.kv.put(key, number);
    this.send(ws, { type: "state", state: { ...state, version: `${state.version}+reload` } });
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 切れたソケット。端末側が接続し直して状態を受け取る
    }
  }
}

/**
 * 保存する形。後から足した項目は、初期値なら書かない（読むときに`config()`が補う）。
 * 前の版へ戻したときに、知らない項目で入力ページの保存が断られる大会を、新しい設定を選んだ大会だけにする
 */
function storedConfig(config: EventConfig): Partial<EventConfig> {
  const { teamJoin, screenQr, showAnswerTime, ...rest } = config;
  return {
    ...rest,
    ...(teamJoin === "url" ? {} : { teamJoin }),
    ...(screenQr ? {} : { screenQr }),
    ...(showAnswerTime ? { showAnswerTime } : {}),
  };
}
