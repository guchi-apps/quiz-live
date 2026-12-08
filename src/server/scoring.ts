/**
 * 集計。進行の仕組み（quiz-event.ts）はこの関数だけを呼ぶ。
 *
 * 順位は正解した問題の点数の合計だけで決め、回答の受付時刻は使わない。
 * 同点は数値予想問題（同点決勝）の正解との差で分け、差も同じなら同じ順位のまま。
 */
import { isSharedAnswer, type EventConfig, type Question } from "../shared/config";
import type { RankingEntry, TeamRankingEntry } from "../shared/protocol";

export interface ScoringInput {
  config: EventConfig;
  questions: Question[];
  /** 正解発表が済んだ問題の番号（1始まり）。集計の対象はこれだけ */
  revealed: number[];
  participants: { id: string; nickname: string; teamCode: string | null }[];
  /** 受付時刻は採点に使わないため渡さない */
  answers: { participantId: string; question: number; choice: number }[];
  /** 正解発表が済んだ同点決勝（発表の順） */
  tiebreaks?: TiebreakRound[];
}

export interface TiebreakRound {
  /** 出題した相手の参加者ID */
  targets: readonly string[];
  answer: number;
  /** 参加者ID → 予想値 */
  guesses: ReadonlyMap<string, number>;
}

export interface RankGroup {
  rank: number;
  participantIds: string[];
}

/** 同点決勝1問で順位を分けた、1つの組 */
export interface TiebreakOutcome {
  /** 分ける前の順位 */
  rank: number;
  /** 正解に近い順。`rank`はこの問題で決まった順位 */
  entries: { participantId: string; rank: number; value: number | null }[];
}

export interface TeamStanding extends TeamRankingEntry {
  code: string;
  /** 正解した問題数（1チーム1回答のチームだけ。ほかは0） */
  correct: number;
}

export interface Standings {
  /** 順位の順に全員分 */
  individuals: (RankingEntry & { participantId: string })[];
  /** 順位の順。個人戦では空。`code`・`correct`はサーバーの中だけで使う */
  teams: TeamStanding[];
  /** 同点決勝が必要な組（`upToRank`位まで。`tiebreak`が`none`なら空） */
  ties: RankGroup[];
  /** `ScoringInput.tiebreaks`と同じ順 */
  tiebreaks: TiebreakOutcome[][];
}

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

export function computeStandings(input: ScoringInput): Standings {
  const { config, questions, participants, answers, tiebreaks = [] } = input;
  const revealed = new Set(input.revealed);
  // 1問も発表していないうちは、全員同点の順位を出さない
  if (revealed.size === 0) return EMPTY_STANDINGS;

  const totals = new Map(participants.map(({ id }) => [id, { score: 0, correct: 0 }]));
  const answered = new Set<string>();
  for (const { participantId, question, choice } of answers) {
    const total = totals.get(participantId);
    if (!total || !revealed.has(question)) continue;
    answered.add(participantId);
    const item = questions[question - 1];
    if (item?.answer === choice) {
      total.score += item.points;
      total.correct += 1;
    }
  }

  let groups = groupBy(
    participants.map(({ id }) => id),
    (id) => -totals.get(id)!.score,
  );

  const outcomes = tiebreaks.map(({ targets, answer, guesses }) => {
    const asked = new Set(targets);
    const outcome: TiebreakOutcome[] = [];
    groups = withRanks(groups).flatMap(({ rank, items }) => {
      // 全員がこの問題を出された組だけを分ける（出されていない人とは比べられない）
      if (items.length < 2 || !items.every((id) => asked.has(id))) return [items];
      const split = groupBy(items, (id) => distance(guesses.get(id), answer));
      outcome.push({
        rank,
        entries: withRanks(split).flatMap((part) =>
          part.items.map((participantId) => ({
            participantId,
            rank: rank + part.rank - 1,
            value: guesses.get(participantId) ?? null,
          })),
        ),
      });
      return split;
    });
    return outcome;
  });

  const teams = config.mode === "team" ? teamStandings(config, participants, totals, answered) : [];
  // 1チーム1回答では、押した人に点が偏るだけなので個人の順位と同点決勝を出さない
  if (isSharedAnswer(config)) return { individuals: [], teams, ties: [], tiebreaks: [] };

  const teamNames = new Map(config.teams.map((team) => [team.code, team.name]));
  const byId = new Map(participants.map((participant) => [participant.id, participant]));
  const individuals = withRanks(groups).flatMap(({ rank, items }) =>
    items.map((id) => {
      const { nickname, teamCode } = byId.get(id)!;
      return {
        participantId: id,
        rank,
        nickname,
        teamName: teamNames.get(teamCode ?? "") ?? null,
        ...totals.get(id)!,
      };
    }),
  );

  const { tiebreak } = config;
  const ties =
    tiebreak.type === "numeric"
      ? withRanks(groups)
          .filter(({ rank, items }) => items.length > 1 && rank <= tiebreak.upToRank)
          .map(({ rank, items }) => ({ rank, participantIds: items }))
      : [];

  return {
    individuals,
    teams,
    ties,
    tiebreaks: outcomes,
  };
}

function teamStandings(
  config: EventConfig,
  participants: ScoringInput["participants"],
  totals: Map<string, { score: number; correct: number }>,
  answered: Set<string>,
): TeamStanding[] {
  const shared = isSharedAnswer(config);
  const teams = config.teams.map((team) => {
    const registered = participants.filter(({ teamCode }) => teamCode === team.code);
    // 1チーム1回答では、回答はチームに1つだけ残る（押した人の行）。人数は登録した人
    if (shared) {
      const of = (key: "score" | "correct") =>
        registered.reduce((total, { id }) => total + totals.get(id)![key], 0);
      const { code, name, color } = team;
      return { code, name, color, score: of("score"), members: registered.length, correct: of("correct") };
    }
    // 発表済みの問題に1問も回答していない人（登録だけの人・二重登録）は数えない
    const members = registered.filter(({ id }) => answered.has(id));
    const sum = members.reduce((total, { id }) => total + totals.get(id)!.score, 0);
    const score =
      config.teamScoring === "sum" ? sum : members.length > 0 ? sum / members.length : 0;
    return { code: team.code, name: team.name, color: team.color, score, members: members.length, correct: 0 };
  });
  return withRanks(groupBy(teams, (team) => -team.score)).flatMap(({ rank, items }) =>
    items.map((team) => ({ rank, ...team })),
  );
}
