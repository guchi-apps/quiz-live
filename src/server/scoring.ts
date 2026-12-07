/**
 * 集計。進行の仕組み（quiz-event.ts）はこの関数だけを呼ぶ。
 * 中身は#8で実装する。それまで順位は空になる。
 */
import type { EventConfig, Question } from "../shared/config";
import type { RankingEntry, TeamRankingEntry } from "../shared/protocol";

export interface ScoringInput {
  config: EventConfig;
  questions: Question[];
  /** 正解発表が済んだ問題の番号（1始まり）。集計の対象はこれだけ */
  revealed: number[];
  participants: { id: string; nickname: string; teamCode: string | null }[];
  /** 受付時刻は採点に使わないため渡さない */
  answers: { participantId: string; question: number; choice: number }[];
}

export interface Standings {
  /** 順位の順に全員分 */
  individuals: (RankingEntry & { participantId: string })[];
  /** 順位の順。個人戦では空 */
  teams: TeamRankingEntry[];
}

export function computeStandings(_input: ScoringInput): Standings {
  return { individuals: [], teams: [] };
}
