/**
 * 役割ごとに送る内容を作る。何を誰に見せるかはこのファイルで決まる
 * （正解を参加者・スクリーンへ早く送らないことも含む）。
 */
import packageJson from "../../package.json";
import { isSharedAnswer, TIEBREAK_SECONDS, type EventConfig, type Question, leadMs } from "../shared/config";
import {
  REVEAL_COUNTS_MS,
  type AdminState,
  type CutCandidate,
  type CutView,
  type EventState,
  type Phase,
  type IntroView,
  type PlayerSelf,
  type PlayersResult,
  type PlayerState,
  type QuestionView,
  type RankingView,
  type RevealView,
  type StandbyView,
  type Role,
  type SoundOn,
  type ScreenState,
  type TiebreakResult,
  type TiebreakView,
  type ThemeId,
} from "../shared/protocol";
import { nextQuestionNumber } from "../shared/next";
import {
  choiceCounts as countChoices,
  comboCounts,
  decodePicks,
  encodePicks,
  exactCount,
  pickKind,
  pickRule,
} from "../shared/picks";
import { survivedCut, type Cut, type RankGroup, type Standings } from "./scoring";

/** 司会用画面に出す順位の人数 */
const ADMIN_RANKING_SIZE = 15;
/** スクリーン・参加者へ送る、組み合わせごとの人数の上位の数 */
const COMBO_SIZE = 5;

export interface Progress {
  phase: Phase;
  /** 今の問題の番号（1始まり）。待機中・ランキングは`null` */
  number: number | null;
  /** 出題の通し番号。リセットしても戻さない */
  round: number;
  startedAt: number;
  /** 猶予時間を含めた締め切りの時刻 */
  deadline: number;
  /** 最後に回答を受け付けた時刻。今は画面に出さないが、前の版へ戻したときに読めるよう保存は続ける */
  lastAnswerAt: number | null;
  /** 正解発表を始めた時刻。この項目より前に保存した進行には無い */
  revealedAt?: number;
  /** 司会が正解の強調を押した時刻（`revealHighlight`が`manual`の大会）。発表のたびに消す */
  highlightedAt?: number | null;
  asked: number[];
  revealed: number[];
  // 以下は同点決勝の分。この項目より前に保存した進行には無い
  /** 今出している数値予想問題と、出題した時点の同点の組。このとき`number`は`null` */
  tiebreak?: { number: number; groups: RankGroup[] } | null;
  tiebreakAsked?: number[];
  /** 順位に反映する同点決勝（発表の順）。通常の問題で得点が変わると空に戻す */
  tiebreakResults?: { number: number; targets: string[] }[];
  /**
   * ランキング・待機へ切り替える前の問題。`resume`でこの画面へ戻す。
   * 締め切り・正解発表から切り替えたときだけ入り、出題・設定の保存・リセットで消す
   */
  paused?: Paused | null;
  /** 待機中に操作説明を映している。待機以外へ移る操作では消す。この項目より前に保存した進行には無い */
  intro?: boolean;
  /** 発表済みの足切り（発表の順）。この項目より前に保存した進行には無い */
  cuts?: Cut[];
  /** 待機中に、最後の足切りの結果を映している。待機以外へ移る操作では消す */
  cutShown?: boolean;
  /** 待機中に、この番号の問題の問題文と回答時間だけを出している。他の操作では消す */
  ready?: number | null;
  /** 順番選択の問題の正解発表で、司会の操作で出した位置の数。発表のたびに0に戻す */
  orderShown?: number;
}

export interface Paused {
  phase: "closed" | "reveal";
  number: number | null;
  tiebreak: { number: number; groups: RankGroup[] } | null;
}

export interface Participant {
  id: string;
  nickname: string;
  teamCode: string | null;
}

export interface Snapshot {
  now: number;
  config: EventConfig | null;
  /** データを削除した大会 */
  ended: boolean;
  theme: ThemeId;
  progress: Progress;
  participants: Map<string, Participant>;
  /** 今の問題の回答（参加者ID → 選択肢）。1チーム1回答では1チーム1件（押した人の行） */
  answers: Map<string, number>;
  /** 今の問題の回答時間（参加者ID → ミリ秒） */
  times: Map<string, number>;
  /** 今の同点決勝の予想値（参加者ID → 値）。チーム戦ではチームに1件（送った人の行） */
  guesses: Map<string, number>;
  /** 問題の番号 → 回答数 */
  answeredByQuestion: Map<number, number>;
  standings: Standings;
  /** 今から足切りできる区切り。司会にだけ送る */
  cutting: CutCandidate | null;
  connections: Record<Role, number>;
  /** 効果音を鳴らしている画面の数（全数） */
  soundOn: SoundOn;
  /** アクセスキーを決めていなければ`null` */
  accessPass: string | null;
}

/** 同点決勝の対象か。組の`ids`は、チーム戦ではチームコード */
export function inTiebreak(
  config: EventConfig | null,
  participant: Participant,
  groups: RankGroup[],
): boolean {
  const id = config?.mode === "team" ? participant.teamCode : participant.id;
  return id !== null && groups.some((group) => group.ids.includes(id));
}

/** チーム戦で、チームの予想とそれを送った人。予想はチームの誰かの行として1件だけ残る */
function teamGuess(snapshot: Snapshot, teamCode: string | null): { value: number; by: Participant } | null {
  for (const [id, value] of snapshot.guesses) {
    const by = snapshot.participants.get(id);
    if (by && by.teamCode === teamCode) return { value, by };
  }
  return null;
}

/** 同点決勝の結果・予想値の1行の名前と色。チーム戦ではチーム */
function entryLabel(snapshot: Snapshot, id: string): { nickname: string; color: string | null } {
  if (snapshot.config?.mode === "team") {
    const team = snapshot.config.teams.find((item) => item.code === id);
    return { nickname: team?.name ?? "", color: team?.color ?? null };
  }
  return { nickname: snapshot.participants.get(id)?.nickname ?? "", color: null };
}

function currentQuestion({ config, progress }: Snapshot): Question | null {
  if (progress.number === null) return null;
  return config?.questions[progress.number - 1] ?? null;
}

function questionView(snapshot: Snapshot): QuestionView | null {
  const { config, progress, now } = snapshot;
  const question = currentQuestion(snapshot);
  if (!config || !question) return null;

  const open = progress.phase === "question";
  const limitAt = progress.startedAt + leadMs(question.seconds) + question.seconds * 1000;
  return {
    round: progress.round,
    number: progress.number!,
    total: config.questions.length,
    text: question.q,
    choices: question.choices,
    ...(question.images ? { images: question.images } : {}),
    ...pickField(question),
    points: question.points,
    seconds: question.seconds,
    hasNote: Boolean(question.note),
    allowChange: config.allowChange,
    remainingMs: open ? Math.max(0, limitAt - now) : 0,
    graceRemainingMs: open ? Math.max(0, progress.deadline - Math.max(now, limitAt)) : 0,
  };
}

const pickField = (question: Question) => {
  const pick = pickRule(question);
  return pick ? { pick } : {};
};

function choiceCounts(snapshot: Snapshot, question: Question): number[] {
  return countChoices(question, snapshot.answers.values());
}

/**
 * 複数選択・順番選択の、正解の人数と組み合わせごとの人数。`size`は載せる上位の数（`null`は全部）。
 * 正解が上位に入っていなければ、最後に正解を足す
 */
function comboFields(snapshot: Snapshot, question: Question, size: number | null) {
  if (pickKind(question) === "single") return {};
  const all = comboCounts(snapshot.answers.values());
  const exact = exactCount(question, snapshot.answers.values());
  if (size === null) return { exact, combos: all };
  const combos = all.slice(0, size);
  const correct = all.find(({ code }) => code === question.answer);
  if (correct && !combos.includes(correct)) combos.push(correct);
  const rest = all.filter((combo) => !combos.includes(combo));
  return {
    exact,
    combos,
    others: { kinds: rest.length, count: rest.reduce((sum, { count }) => sum + count, 0) },
  };
}

/** 出した位置の選択肢の人数だけを残す */
const prefixCounts = (counts: number[], prefix: number[]) =>
  counts.map((count, index) => (prefix.includes(index + 1) ? count : 0));

/**
 * 順番選択の正解を司会が1つずつ出している間に、参加者へ送る正解発表。出した位置までの正解と人数だけを載せ、
 * 正誤が分かる組み合わせの人数と正解の人数は載せない
 */
function orderInProgress(snapshot: Snapshot, reveal: RevealView | null): RevealView | null {
  const question = currentQuestion(snapshot);
  if (!reveal || !question || !orderPending(snapshot)) return null;
  const shown = reveal.shown ?? 0;
  const prefix = decodePicks(question.answer).slice(0, shown);
  return {
    answer: encodePicks(prefix),
    note: null,
    counts: prefixCounts(reveal.counts, prefix),
    shown,
    highlightInMs: null,
  };
}

/**
 * 順番選択の正解を出している間に、スクリーンへ送る正解発表。スクリーン役は認証なしでつなげるので、
 * 正解と人数は出した位置までにし、正解が分かる項目（正解の人数、上位の外から足した正解の組み合わせ）は載せない。
 * 人数は正しい順ほど多いため、全部送ると大小から順番が読める
 */
function orderScreenReveal(snapshot: Snapshot, reveal: RevealView | null): RevealView | null {
  const question = currentQuestion(snapshot);
  if (!reveal || !question || !orderPending(snapshot)) return reveal;
  const { exact: _, combos: __, others: ___, ...rest } = reveal;
  const prefix = decodePicks(question.answer).slice(0, reveal.shown ?? 0);
  const all = comboCounts(snapshot.answers.values());
  const hidden = all.slice(COMBO_SIZE);
  return {
    ...rest,
    answer: encodePicks(prefix),
    counts: prefixCounts(reveal.counts, prefix),
    note: null,
    combos: all.slice(0, COMBO_SIZE),
    others: { kinds: hidden.length, count: hidden.reduce((sum, { count }) => sum + count, 0) },
  };
}

/** 順番選択の問題で、全部の位置を出し終えていない */
const orderPending = ({ config, progress }: Snapshot): boolean => {
  const question = progress.number === null ? undefined : config?.questions[progress.number - 1];
  return (
    progress.phase === "reveal" &&
    !progress.tiebreak &&
    !!question &&
    pickKind(question) === "order" &&
    (progress.orderShown ?? 0) < question.choices.length
  );
};

/**
 * 正解を強調するまでの残り。`countsMs`は人数を読む時間。
 * 司会の操作で強調する大会は、押されるまで`null`。押されても人数を読む時間が過ぎるまでは待つ
 */
function highlightIn(snapshot: Snapshot, countsMs: number): number | null {
  const { config, progress, now } = snapshot;
  const shown = (progress.revealedAt ?? 0) + countsMs;
  // 順番選択は大会の設定によらず、司会が最後の位置を出した時点で強調する
  if (orderPending(snapshot)) return null;
  // `revealHighlight`・`revealDelaySeconds`は、この項目より前に読み込んだ設定には無い
  if (config?.revealHighlight === "manual" || progress.highlightedAt) {
    const at = progress.highlightedAt ?? null;
    return at === null ? null : Math.max(0, Math.max(shown, at) - now);
  }
  return Math.max(0, shown + (config?.revealDelaySeconds ?? 3) * 1000 - now);
}

/**
 * 正解発表中で、司会が「正解を出す」を押していない。この間、参加者には正誤が分かる内容を送らない
 * （画面側の待ちだけに頼ると、更新前から開いたままの画面で正解が出る）
 */
function awaitingHighlight(snapshot: Snapshot): boolean {
  const { config, progress } = snapshot;
  if (orderPending(snapshot)) return true;
  return progress.phase === "reveal" && config?.revealHighlight === "manual" && !progress.highlightedAt;
}

function revealView(snapshot: Snapshot, comboSize: number | null): RevealView | null {
  const question = currentQuestion(snapshot);
  const { config, progress } = snapshot;
  if (progress.phase !== "reveal" || !config || !question) return null;
  return {
    answer: question.answer,
    note: question.note,
    counts: choiceCounts(snapshot, question),
    ...comboFields(snapshot, question, comboSize),
    ...(pickKind(question) === "order"
      ? { shown: Math.min(progress.orderShown ?? 0, question.choices.length) }
      : {}),
    highlightInMs: highlightIn(snapshot, REVEAL_COUNTS_MS),
  };
}

/** 同点決勝の結果。`size`は組ごとに載せる人数 */
function tiebreakResult(snapshot: Snapshot, size: number): TiebreakResult | null {
  const { config, progress, standings, participants } = snapshot;
  if (!config || !progress.tiebreak || progress.phase !== "reveal") return null;
  const { number } = progress.tiebreak;
  const index = (progress.tiebreakResults ?? []).findIndex((item) => item.number === number);
  return {
    answer: config.tiebreakQuestions[number - 1]!.answer,
    // 選択肢の人数は無いので、`revealDelaySeconds`の間（か司会の操作）だけを待つ
    highlightInMs: highlightIn(snapshot, 0),
    groups: (standings.tiebreaks[index] ?? []).map(({ rank, entries }) => ({
      rank,
      count: entries.length,
      entries: entries.slice(0, size).map((entry) => ({
        rank: entry.rank,
        ...entryLabel(snapshot, entry.id),
        by: entry.by === null ? null : (participants.get(entry.by)?.nickname ?? null),
        value: entry.value,
      })),
    })),
  };
}

function tiebreakView(snapshot: Snapshot, size: number): TiebreakView | null {
  const { config, progress, now } = snapshot;
  const current = progress.tiebreak;
  const question = current && config?.tiebreakQuestions[current.number - 1];
  if (!config || !current || !question) return null;

  const open = progress.phase === "question";
  const seconds = question.seconds ?? TIEBREAK_SECONDS;
  const limitAt = progress.startedAt + leadMs(seconds) + seconds * 1000;
  return {
    round: progress.round,
    number: current.number,
    text: question.q,
    unit: question.unit,
    seconds,
    allowChange: config.allowChange,
    remainingMs: open ? Math.max(0, limitAt - now) : 0,
    graceRemainingMs: open ? Math.max(0, progress.deadline - Math.max(now, limitAt)) : 0,
    groups: current.groups.map(({ rank, ids }) => ({ rank, count: ids.length })),
    result: tiebreakResult(snapshot, size),
  };
}

function introView({ config, progress }: Snapshot): IntroView | null {
  if (!config || progress.phase !== "idle" || !progress.intro) return null;
  return {
    allowChange: config.allowChange,
    scoring: config.mode === "team" ? config.teamScoring : "individual",
    next: nextQuestionNumber(config.questions.length, progress.asked, progress.cuts?.at(-1)?.after ?? 0),
  };
}

function standbyView({ config, progress }: Snapshot): StandbyView | null {
  if (!config || progress.phase !== "idle" || !progress.ready) return null;
  const question = config.questions[progress.ready - 1];
  if (!question) return null;
  return {
    number: progress.ready,
    total: config.questions.length,
    text: question.q,
    choices: question.choices,
    ...(question.images ? { images: question.images } : {}),
    ...pickField(question),
    points: question.points,
    seconds: question.seconds,
  };
}

/** 発表済みの最後の足切り */
function lastCutView({ config, progress }: Snapshot): CutView | null {
  const cuts = progress.cuts ?? [];
  const cut = cuts[cuts.length - 1];
  if (!config || !cut) return null;
  const from = (cuts[cuts.length - 2]?.after ?? 0) + 1;
  const scores = Object.values(cut.scores);
  const survivors = scores.filter((score) => score >= cut.minScore).length;
  const max = config.questions
    .slice(from - 1, cut.after)
    .reduce((sum, question, index) => sum + (progress.revealed.includes(from + index) ? question.points : 0), 0);
  return {
    section: cuts.length,
    from,
    to: cut.after,
    max,
    rule: cut.rule,
    minScore: cut.minScore,
    survivors,
    eliminated: scores.length - survivors,
  };
}

function rankingView({ config, progress, standings }: Snapshot, size: number, withTime: boolean): RankingView {
  return {
    entries: standings.individuals
      .slice(0, size)
      .map(({ participantId: _, eliminatedIn: __, time, untimed, ...entry }) => (withTime && !untimed ? { ...entry, time } : entry)),
    teams:
      config?.mode === "team"
        ? standings.teams.map(({ code: _, correct: __, ...team }) => team)
        : null,
    final: config !== null && progress.revealed.length === config.questions.length,
  };
}

function playerSelf(snapshot: Snapshot, participantId: string | null): PlayerSelf | null {
  const me = participantId === null ? undefined : snapshot.participants.get(participantId);
  if (!me) return null;

  const team = snapshot.config?.teams.find(({ code }) => code === me.teamCode);
  const { phase } = snapshot.progress;
  const shared = isSharedAnswer(snapshot.config);
  // 順位・正解数の変化でも正誤が分かる
  const showStanding = (phase === "reveal" && !awaitingHighlight(snapshot)) || phase === "ranking";
  const teamAnswer = shared ? teamAnswerOf(snapshot, me) : null;
  const showTime = snapshot.config?.showAnswerTime === true;
  const mine = !showStanding
    ? undefined
    : shared
      ? snapshot.standings.teams.find(({ code }) => code === me.teamCode)
      : snapshot.standings.individuals.find((entry) => entry.participantId === me.id);
  const cut = snapshot.progress.cuts?.at(-1);
  return {
    ...(cut ? { eliminated: !survivedCut(cut, me.id) } : {}),
    ...(cut && snapshot.progress.cutShown
      ? { sectionScore: Object.hasOwn(cut.scores, me.id) ? cut.scores[me.id]! : null }
      : {}),
    nickname: me.nickname,
    team: team ? { name: team.name, color: team.color } : null,
    answer: shared ? (teamAnswer?.choice ?? null) : (snapshot.answers.get(me.id) ?? null),
    ...(showTime ? { answerTime: shared ? null : (snapshot.times.get(me.id) ?? null) } : {}),
    teamAnswer,
    tiebreak: snapshot.progress.tiebreak && inTiebreak(snapshot.config, me, snapshot.progress.tiebreak.groups)
      ? tiebreakSelf(snapshot, me)
      : null,
    standing: mine
      ? {
          rank: mine.rank,
          total: (shared ? snapshot.standings.teams : snapshot.standings.individuals).length,
          score: mine.score,
          correct: mine.correct,
          ...(showTime && !shared && !("untimed" in mine) ? { time: (mine as { time: number }).time } : {}),
        }
      : null,
  };
}

/** 同点決勝の対象の人の予想。チーム戦ではチームの予想と送った人 */
function tiebreakSelf(snapshot: Snapshot, me: Participant): NonNullable<PlayerSelf["tiebreak"]> {
  if (snapshot.config?.mode !== "team") return { value: snapshot.guesses.get(me.id) ?? null, by: null };
  const guess = teamGuess(snapshot, me.teamCode);
  return guess
    ? { value: guess.value, by: { nickname: guess.by.nickname, mine: guess.by.id === me.id } }
    : { value: null, by: null };
}

/** 1チーム1回答で、自分のチームの今の回答。チームの回答は、押した人の行として1件だけ残る */
function teamAnswerOf(snapshot: Snapshot, me: Participant): PlayerSelf["teamAnswer"] {
  for (const [id, choice] of snapshot.answers) {
    const by = snapshot.participants.get(id);
    if (by && by.teamCode === me.teamCode) {
      return { choice, nickname: by.nickname, mine: id === me.id };
    }
  }
  return null;
}

/** 回答できる数。1チーム1回答では参加者のいるチームの数、足切りの後は勝ち残っている人数 */
function answerTargets(snapshot: Snapshot): number {
  const cut = snapshot.progress.cuts?.at(-1);
  if (cut) return [...snapshot.participants.keys()].filter((id) => survivedCut(cut, id)).length;
  if (!isSharedAnswer(snapshot.config)) return snapshot.participants.size;
  const teams = new Set<string | null>();
  for (const { teamCode } of snapshot.participants.values()) teams.add(teamCode);
  return teams.size;
}

function teamCounts(snapshot: Snapshot, teams: { code: string }[]): number[] {
  const counts = new Map(teams.map(({ code }) => [code, 0]));
  for (const { teamCode } of snapshot.participants.values()) {
    if (teamCode !== null && counts.has(teamCode)) counts.set(teamCode, counts.get(teamCode)! + 1);
  }
  return teams.map(({ code }) => counts.get(code)!);
}

/** 司会の参加者の一覧。全員分の回答を含むので、状態の配信には載せず、求められたときに作る */
export function buildPlayers(
  { config, progress, participants, standings }: Snapshot,
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>,
  /** 問題の番号 → 参加者ID → 回答時間（ミリ秒） */
  times: Map<number, Map<string, number>> = new Map(),
): PlayersResult {
  const questions = (config?.questions ?? []).flatMap((item, index) =>
    progress.revealed.includes(index + 1)
      ? [
          {
            number: index + 1,
            text: item.q,
            choices: item.choices,
            ...(item.images ? { images: item.images } : {}),
            ...pickField(item),
            answer: item.answer,
          },
        ]
      : [],
  );
  const teamNames = new Map(config?.teams.map((team) => [team.code, team.name]));
  const ranked = new Map(standings.individuals.map((entry) => [entry.participantId, entry]));
  // 1チーム1回答は個人の順位が無い。各人にチームの順位・得点・回答（押した人の行）を出す
  const shared = isSharedAnswer(config);
  const teamRanks = new Map(standings.teams.map((team) => [team.code, team]));
  /** 1チーム1回答のチームの回答と回答時間（押した人の行） */
  const byTeam = (source: Map<number, Map<string, number>>) =>
    new Map(
      questions.map(({ number }) => {
        const values = new Map<string | null, number>();
        for (const [id, value] of source.get(number) ?? []) {
          values.set(participants.get(id)?.teamCode ?? null, value);
        }
        return [number, values];
      }),
    );
  const teamChoices = byTeam(answers);
  const teamTimes = byTeam(times);
  /** チームの回答で正解した問題の回答時間の合計。記録の無い正解があれば出さない */
  const teamTime = (teamCode: string | null): number | undefined => {
    let total = 0;
    for (const { number, answer } of questions) {
      if (teamChoices.get(number)?.get(teamCode) !== answer) continue;
      const time = teamTimes.get(number)?.get(teamCode);
      if (time === undefined) return undefined;
      total += time;
    }
    return total;
  };
  return {
    ok: true,
    questions,
    players: [...participants.values()].map(({ id, nickname, teamCode }, index) => {
      const standing = shared ? teamRanks.get(teamCode ?? "") : ranked.get(id);
      return {
        no: index + 1,
        nickname,
        teamName: teamNames.get(teamCode ?? "") ?? null,
        rank: standing?.rank ?? null,
        score: standing?.score ?? 0,
        choices: questions.map(({ number }) =>
          (shared ? teamChoices.get(number)?.get(teamCode) : answers.get(number)?.get(id)) ?? null,
        ),
        times: questions.map(({ number }) =>
          (shared ? teamTimes.get(number)?.get(teamCode) : times.get(number)?.get(id)) ?? null,
        ),
        ...timeField(shared ? teamTime(teamCode) : ranked.get(id)?.untimed ? undefined : (ranked.get(id)?.time ?? 0)),
      };
    }),
  };
}

const timeField = (time: number | undefined) => (time === undefined ? {} : { time });

export function buildState(
  snapshot: Snapshot,
  role: Role,
  participantId: string | null = null,
  /** 司会がアクセスキーで入っている（管理キーではない） */
  viaAccessKey = false,
): EventState {
  const { config, progress } = snapshot;
  const base = {
    version: packageJson.version,
    phase: progress.phase,
    configured: config !== null,
    ...(snapshot.ended ? { ended: true } : {}),
    title: config?.title ?? "",
    mode: config?.mode ?? "individual",
    teamJoin: config?.teamJoin ?? "url",
    screenQr: config?.screenQr ?? true,
    theme: snapshot.theme,
    participantCount: snapshot.participants.size,
    sharedAnswer: isSharedAnswer(config),
    showAnswerTime: config?.showAnswerTime === true,
    answerTargets: answerTargets(snapshot),
    question: questionView(snapshot),
    reveal: revealView(snapshot, role === "admin" ? null : COMBO_SIZE),
    ranking:
      config && progress.phase === "ranking"
        ? rankingView(snapshot, config.rankingSize, config.showAnswerTime === true)
        : null,
    // 司会には全員分の結果を送る
    tiebreak: tiebreakView(
      snapshot,
      role === "admin"
        ? Math.max(snapshot.participants.size, config?.teams.length ?? 0)
        : (config?.rankingSize ?? 0),
    ),
    intro: introView(snapshot),
    cut: progress.phase === "idle" && progress.cutShown ? lastCutView(snapshot) : null,
    standby: standbyView(snapshot),
  } as const;
  const answeredCount = progress.tiebreak ? snapshot.guesses.size : snapshot.answers.size;

  if (role === "player") {
    const me = playerSelf(snapshot, participantId);
    const held = awaitingHighlight(snapshot);
    return {
      ...base,
      reveal: held ? orderInProgress(snapshot, base.reveal) : base.reveal,
      tiebreak: held && base.tiebreak ? { ...base.tiebreak, result: null } : base.tiebreak,
      role,
      me,
      teams: me ? [] : (config?.teams ?? []),
    } satisfies PlayerState;
  }

  if (role === "screen") {
    return {
      ...base,
      reveal: orderScreenReveal(snapshot, base.reveal),
      role,
      teams: config?.teams ?? [],
      teamCounts: config?.mode === "team" && progress.phase === "idle" ? teamCounts(snapshot, config.teams) : [],
      answeredCount,
    } satisfies ScreenState;
  }

  const question = currentQuestion(snapshot);
  return {
    ...base,
    role,
    hasAccessKey: snapshot.accessPass !== null,
    accessPass: viaAccessKey ? snapshot.accessPass : null,
    canSetAccessKey: !viaAccessKey,
    teams: config?.teams ?? [],
    connections: snapshot.connections,
    soundOn: snapshot.soundOn,
    answeredCount,
    resumable: !!progress.paused,
    revealHighlight: config?.revealHighlight ?? "auto",
    current: question
      ? { answer: question.answer, counts: choiceCounts(snapshot, question), ...comboFields(snapshot, question, null) }
      : null,
    ranking: rankingView(snapshot, ADMIN_RANKING_SIZE, true),
    cutting: snapshot.cutting,
    lastCut: lastCutView(snapshot),
    questions: (config?.questions ?? []).map((item, index) => ({
      number: index + 1,
      text: item.q,
      choices: item.choices,
      ...(item.images ? { images: item.images } : {}),
      ...pickField(item),
      answer: item.answer,
      points: item.points,
      seconds: item.seconds,
      note: item.note,
      answeredCount: snapshot.answeredByQuestion.get(index + 1) ?? 0,
      asked: progress.asked.includes(index + 1),
      revealed: progress.revealed.includes(index + 1),
    })),
    tiebreakQuestions: (config?.tiebreakQuestions ?? []).map((item, index) => ({
      ...item,
      seconds: item.seconds ?? TIEBREAK_SECONDS,
      number: index + 1,
      asked: progress.tiebreakAsked?.includes(index + 1) ?? false,
      revealed: progress.tiebreakResults?.some((result) => result.number === index + 1) ?? false,
      resultOrder: progress.tiebreakResults?.findIndex((result) => result.number === index + 1) ?? -1,
    })),
    ties: snapshot.standings.ties.map(({ rank, ids }) => ({
      rank,
      members: ids.map((id) => {
        const { nickname, color } = entryLabel(snapshot, id);
        return { name: nickname, color };
      }),
    })),
    tiebreakGuesses:
      progress.tiebreak?.groups.flatMap(({ rank, ids }) =>
        ids.map((id) => {
          const guess =
            config?.mode === "team"
              ? teamGuess(snapshot, id)
              : snapshot.guesses.has(id)
                ? { value: snapshot.guesses.get(id)!, by: null }
                : null;
          return {
            rank,
            ...entryLabel(snapshot, id),
            by: guess?.by?.nickname ?? null,
            value: guess?.value ?? null,
          };
        }),
      ) ?? null,
  } satisfies AdminState;
}
