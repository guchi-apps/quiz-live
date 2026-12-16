/**
 * 集計。進行の仕組み（quiz-event.ts）はこの関数だけを呼ぶ。
 *
 * 順位は正解した問題の点数の合計で決める。同点は、`tiebreak.type`が`numeric`なら数値予想問題
 * （同点決勝）の正解との差で、`time`なら正解した問題の回答時間の合計が短い順で分け、それも同じなら
 * 同じ順位のまま。`time`は出題せずに集計だけで分ける（`ties`は空）。
 * チーム戦ではチームの同点だけを分け（予想はチームで1つ）、個人の順位の同点は分けない。
 */
import { isSharedAnswer, type EventConfig, type Question } from "../shared/config";
import type { CutRule } from "../shared/cut";
import type { RankingEntry, TeamRankingEntry } from "../shared/protocol";

export interface ScoringInput {
  config: EventConfig;
  questions: Question[];
  /** 正解発表が済んだ問題の番号（1始まり）。集計の対象はこれだけ */
  revealed: number[];
  participants: { id: string; nickname: string; teamCode: string | null }[];
  /** `elapsedMs`は回答時間（記録の無い回答は`null`か無し）。同点を回答時間で分ける大会だけ順位に使う */
  answers: { participantId: string; question: number; choice: number; elapsedMs?: number | null }[];
  /** 正解発表が済んだ同点決勝（発表の順） */
  tiebreaks?: TiebreakRound[];
  /** 発表済みの足切り（発表の順。個人戦だけ） */
  cuts?: Cut[];
}

/** 発表した足切り1回分 */
export interface Cut {
  /** この番号の問題までがセクション */
  after: number;
  rule: CutRule;
  /** 通過に必要だったセクションの得点 */
  minScore: number;
  /** 発表した時点で勝ち残っていた人の、セクションの得点。載っていない人は対象外 */
  scores: Record<string, number>;
}

export const survivedCut = (cut: Cut, id: string): boolean =>
  Object.hasOwn(cut.scores, id) && cut.scores[id]! >= cut.minScore;

/** 第`from`問から第`to`問までの、発表済みの問題の得点 */
export function sectionScores(
  input: Pick<ScoringInput, "questions" | "revealed" | "answers">,
  ids: Iterable<string>,
  from: number,
  to: number,
): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const id of ids) scores[id] = 0;
  const revealed = new Set(input.revealed);
  for (const { participantId, question, choice } of input.answers) {
    if (!Object.hasOwn(scores, participantId)) continue;
    if (question < from || question > to || !revealed.has(question)) continue;
    const item = input.questions[question - 1];
    if (item?.answer === choice) scores[participantId]! += item.points;
  }
  return scores;
}

export interface TiebreakRound {
  /** 出題した相手（`RankGroup.ids`と同じ。個人戦は参加者ID、チーム戦はチームコード） */
  targets: readonly string[];
  answer: number;
  /** 参加者ID → 予想値。チーム戦はチームに1件（送った人の行） */
  guesses: ReadonlyMap<string, number>;
}

/** 同点の組。`ids`は個人戦では参加者ID、チーム戦ではチームコード */
export interface RankGroup {
  rank: number;
  ids: string[];
}

/** 同点決勝1問で順位を分けた、1つの組 */
export interface TiebreakOutcome {
  /** 分ける前の順位 */
  rank: number;
  /**
   * 正解に近い順。`id`は`RankGroup.ids`と同じ、`rank`はこの問題で決まった順位。
   * `by`は予想を送った参加者ID（チーム戦。未回答・個人戦は`null`）
   */
  entries: { id: string; rank: number; value: number | null; by: string | null }[];
}

export interface TeamStanding extends TeamRankingEntry {
  code: string;
  /** 正解した問題数（1チーム1回答のチームだけ。ほかは0） */
  correct: number;
}

export interface Standings {
  /** 順位の順に全員分。チーム戦では同点決勝を反映しない（同点決勝はチームの順位を分ける） */
  individuals: (RankingEntry & {
    participantId: string;
    time: number;
    /** 回答時間の記録が無い正解がある。`time`はその問題を含まないので、合計として出さない */
    untimed?: true;
    /** 脱落したセクションの番号（1始まり）。最初の足切りより後に登録した人は0 */
    eliminatedIn?: number;
  })[];
  /** 順位の順。個人戦では空。`code`・`correct`はサーバーの中だけで使う */
  teams: TeamStanding[];
  /** 同点決勝が必要な組（`upToRank`位まで。`tiebreak`が`none`なら空）。チーム戦ではチームの組 */
  ties: RankGroup[];
  /** `ScoringInput.tiebreaks`と同じ順 */
  tiebreaks: TiebreakOutcome[][];
}

/** 1人の集計。`time`は正解した問題の回答時間の合計（ミリ秒） */
type Totals = { score: number; correct: number; time: number };

export const EMPTY_STANDINGS: Standings = { individuals: [], teams: [], ties: [], tiebreaks: [] };

/** 順位の順に並んだ組を、順位（1位、1位、3位…）付きにする */
function withRanks<T>(groups: T[][]): { rank: number; items: T[] }[] {
  let rank = 1;
  return groups.map((items) => {
    const group = { rank, items };
    rank += items.length;
    return group;
  });
}

/** 値の小さい順に並べ、同じ値をまとめる。同じ値の中は元の順 */
function groupBy<T>(items: T[], key: (item: T) => number): T[][] {
  const sorted = [...items].sort((a, b) => Math.sign(key(a) - key(b)) || 0);
  const groups: T[][] = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (last && key(last[0]!) === key(item)) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** 正解との差。浮動小数点の誤差で同じ差が分かれないように、6桁にそろえる。未回答は最後 */
const distance = (guess: number | undefined, answer: number) =>
  guess === undefined ? Number.POSITIVE_INFINITY : Math.round(Math.abs(guess - answer) * 1e6);

/** 予想値と、それを送った参加者 */
type Guess = { value: number; by: string | null };

/**
 * 同点決勝を発表の順に適用して、組を分ける。
 * 全員がその問題を出された組だけを分ける（出されていない人・チームとは比べられない）
 */
function applyTiebreaks(
  initial: string[][],
  tiebreaks: readonly TiebreakRound[],
  guessOf: (round: TiebreakRound, id: string) => Guess | undefined,
): { groups: string[][]; outcomes: TiebreakOutcome[][] } {
  let groups = initial;
  const outcomes = tiebreaks.map((round) => {
    const asked = new Set(round.targets);
    const outcome: TiebreakOutcome[] = [];
    groups = withRanks(groups).flatMap(({ rank, items }) => {
      if (items.length < 2 || !items.every((id) => asked.has(id))) return [items];
      const split = groupBy(items, (id) => distance(guessOf(round, id)?.value, round.answer));
      outcome.push({
        rank,
        entries: withRanks(split).flatMap((part) =>
          part.items.map((id) => {
            const guess = guessOf(round, id);
            return { id, rank: rank + part.rank - 1, value: guess?.value ?? null, by: guess?.by ?? null };
          }),
        ),
      });
      return split;
    });
    return outcome;
  });
  return { groups, outcomes };
}

/**
 * 回答時間で同点を分ける（`tiebreak.type`が`time`のとき）。`upToRank`位までの組で、
 * `eligible`が全員に当てはまる組だけを、短い順に分ける。同じ時間なら同じ順位のまま
 */
function splitByTime(
  config: EventConfig,
  groups: string[][],
  timeOf: (id: string) => number,
  eligible: (id: string) => boolean = () => true,
): string[][] {
  const { tiebreak } = config;
  if (tiebreak.type !== "time") return groups;
  return withRanks(groups).flatMap(({ rank, items }) =>
    items.length < 2 || rank > tiebreak.upToRank || !items.every(eligible) ? [items] : groupBy(items, timeOf),
  );
}

/** `upToRank`位までの同点の組。`canAnswer`で外したものは組に入れない（順位は同じまま） */
function tiesOf(
  config: EventConfig,
  groups: string[][],
  canAnswer: (id: string) => boolean = () => true,
): RankGroup[] {
  const { tiebreak } = config;
  if (tiebreak.type !== "numeric") return [];
  return withRanks(groups)
    .map(({ rank, items }) => ({ rank, ids: items.filter(canAnswer) }))
    .filter(({ rank, ids }) => ids.length > 1 && rank <= tiebreak.upToRank);
}

export function computeStandings(input: ScoringInput): Standings {
  const { config, questions, participants, answers, tiebreaks = [], cuts = [] } = input;
  const revealed = new Set(input.revealed);
  // 1問も発表していないうちは、全員同点の順位を出さない
  if (revealed.size === 0) return EMPTY_STANDINGS;

  const totals = new Map(participants.map(({ id }) => [id, { score: 0, correct: 0, time: 0 }]));
  const answered = new Set<string>();
  /** 回答時間の記録が無い正解がある人。合計を比べられないので、回答時間では最後に並べる */
  const untimed = new Set<string>();
  for (const { participantId, question, choice, elapsedMs } of answers) {
    const total = totals.get(participantId);
    if (!total || !revealed.has(question)) continue;
    answered.add(participantId);
    const item = questions[question - 1];
    if (item?.answer === choice) {
      total.score += item.points;
      total.correct += 1;
      total.time += elapsedMs ?? 0;
      if (elapsedMs === null || elapsedMs === undefined) untimed.add(participantId);
    }
  }

  // 勝ち残った回数が多い人が上、同じなら総得点の多い人が上。最初の足切りより後に登録した人は最後
  const passed = (id: string): number => {
    const first = cuts[0];
    if (first && !Object.hasOwn(first.scores, id)) return -1;
    const out = cuts.findIndex((cut) => !survivedCut(cut, id));
    return out < 0 ? cuts.length : out;
  };
  const individualGroups = groupBy(
    participants.map(({ id }) => id),
    // 得点の上限（200問 × 100点）より大きい幅で、段を分ける
    (id) => -(passed(id) * 1e6 + totals.get(id)!.score),
  );
  const eliminatedIn = (id: string): number | null => {
    const count = passed(id);
    return count === cuts.length ? null : count + 1;
  };

  if (config.mode === "team") {
    // チーム戦では、同点決勝はチームの同点だけを分ける（個人の順位の同点は同じ順位のまま）
    const { teams, ties, outcomes } = teamStandings(config, participants, totals, answered, untimed, tiebreaks);
    // 1チーム1回答では、押した人に点が偏るだけなので個人の順位を出さない
    const individuals = isSharedAnswer(config) ? [] : individualEntries(config, participants, totals, untimed, individualGroups, () => null);
    return { individuals, teams, ties, tiebreaks: outcomes };
  }

  const { groups: guessed, outcomes } = applyTiebreaks(individualGroups, tiebreaks, ({ guesses }, id) => {
    const value = guesses.get(id);
    return value === undefined ? undefined : { value, by: null };
  });
  // 脱落した人どうしの同点は分けない（数値予想の同点決勝と同じ）
  const groups = splitByTime(config, guessed, (id) => (untimed.has(id) ? Infinity : totals.get(id)!.time), (id) => eliminatedIn(id) === null);
  return {
    individuals: individualEntries(config, participants, totals, untimed, groups, eliminatedIn),
    teams: [],
    // 足切りで脱落した人は観戦だけなので、同点決勝の対象にしない（同じ順位のまま）
    ties: tiesOf(config, groups, (id) => eliminatedIn(id) === null),
    tiebreaks: outcomes,
  };
}

function individualEntries(
  config: EventConfig,
  participants: ScoringInput["participants"],
  totals: Map<string, Totals>,
  untimed: Set<string>,
  groups: string[][],
  eliminatedIn: (id: string) => number | null,
): Standings["individuals"] {
  const teamNames = new Map(config.teams.map((team) => [team.code, team.name]));
  const byId = new Map(participants.map((participant) => [participant.id, participant]));
  return withRanks(groups).flatMap(({ rank, items }) =>
    items.map((id) => {
      const { nickname, teamCode } = byId.get(id)!;
      const out = eliminatedIn(id);
      return {
        ...(out === null ? {} : { eliminated: true as const, eliminatedIn: out }),
        ...(untimed.has(id) ? { untimed: true as const } : {}),
        participantId: id,
        rank,
        nickname,
        teamName: teamNames.get(teamCode ?? "") ?? null,
        ...totals.get(id)!,
      };
    }),
  );
}

function teamStandings(
  config: EventConfig,
  participants: ScoringInput["participants"],
  totals: Map<string, Totals>,
  answered: Set<string>,
  untimed: Set<string>,
  tiebreaks: readonly TiebreakRound[],
): { teams: TeamStanding[]; ties: RankGroup[]; outcomes: TiebreakOutcome[][] } {
  const shared = isSharedAnswer(config);
  // チームの回答時間（同点を回答時間で分けるときに使う）。戦い方に合わせて、
  // 1チーム1回答はチームの回答の合計、合計はメンバーの総和、平均はメンバーの平均
  const times = new Map<string, number>();
  const teams = new Map(
    config.teams.map((team) => {
      const registered = participants.filter(({ teamCode }) => teamCode === team.code);
      const { code, name, color } = team;
      // 1チーム1回答では、回答はチームに1つだけ残る（押した人の行）。人数は登録した人
      if (shared) {
        const of = (key: keyof Totals) =>
          registered.reduce((total, { id }) => total + totals.get(id)![key], 0);
        times.set(code, registered.some(({ id }) => untimed.has(id)) ? Infinity : of("time"));
        return [code, { code, name, color, score: of("score"), members: registered.length, correct: of("correct") }];
      }
      // 発表済みの問題に1問も回答していない人（登録だけの人・二重登録）は数えない
      const members = registered.filter(({ id }) => answered.has(id));
      const sumOf = (key: keyof Totals) => members.reduce((total, { id }) => total + totals.get(id)![key], 0);
      const perTeam = (sum: number) =>
        config.teamScoring === "sum" ? sum : members.length > 0 ? sum / members.length : 0;
      const score = perTeam(sumOf("score"));
      times.set(code, members.some(({ id }) => untimed.has(id)) ? Infinity : perTeam(sumOf("time")));
      return [code, { code, name, color, score, members: members.length, correct: 0 }];
    }),
  );

  // チームの予想は、チームの誰かの行として1件だけ残る（送ると同じチームの他の人の行を消す）
  const teamOf = new Map(participants.map(({ id, teamCode }) => [id, teamCode]));
  const present = new Set(teamOf.values());
  const teamGuesses = new Map(
    tiebreaks.map((round) => {
      const byTeam = new Map<string, Guess>();
      for (const [id, value] of round.guesses) {
        const code = teamOf.get(id);
        if (code && !byTeam.has(code)) byTeam.set(code, { value, by: id });
      }
      return [round, byTeam];
    }),
  );

  const initial = groupBy([...teams.keys()], (code) => -teams.get(code)!.score);
  const { groups: guessed, outcomes } = applyTiebreaks(initial, tiebreaks, (round, code) =>
    teamGuesses.get(round)!.get(code),
  );
  const groups = splitByTime(config, guessed, (code) => times.get(code)!);
  return {
    teams: withRanks(groups).flatMap(({ rank, items }) =>
      items.map((code) => ({ rank, ...teams.get(code)! })),
    ),
    // 参加者のいないチームは予想を送れないので、同点決勝の対象にしない
    ties: tiesOf(config, groups, (code) => present.has(code)),
    outcomes,
  };
}
