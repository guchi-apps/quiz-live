/** 参加者の一覧の数え方・並び順・絞り込み。DOMに触れないのでテストできる。 */
import type { AdminState, PlayerResult, PlayersResult } from "../../shared/protocol.js";

/** `time`は順位の順で、同じ順位の中は正解した問題の回答時間の合計が短い順 */
export type PlayerSort = "rank" | "time" | "answered" | "joined";

export type Mark = "correct" | "wrong" | "none";

export interface PlayerRow extends PlayerResult {
  /** `PlayersResult.questions`と同じ並び */
  marks: Mark[];
  correct: number;
  answered: number;
}

export function playerRows({ questions, players }: PlayersResult): PlayerRow[] {
  return players.map((player) => {
    const marks = player.choices.map((choice, index): Mark => {
      if (choice === null) return "none";
      return choice === questions[index]!.answer ? "correct" : "wrong";
    });
    return {
      ...player,
      marks,
      correct: marks.filter((mark) => mark === "correct").length,
      answered: marks.filter((mark) => mark !== "none").length,
    };
  });
}

/** 百分率。分母が無ければ「—」 */
export const percent = (part: number, whole: number): string =>
  whole === 0 ? "—" : `${Math.round((part / whole) * 100)}%`;

/** 全員を合わせた数。正解率の分母は回答した数、回答率の分母は人数×発表済みの問題数 */
export function totals(rows: PlayerRow[], questions: number) {
  const answered = rows.reduce((sum, row) => sum + row.answered, 0);
  const correct = rows.reduce((sum, row) => sum + row.correct, 0);
  return {
    correct: percent(correct, answered),
    answered: percent(answered, rows.length * questions),
  };
}

/** 全角・半角と大文字・小文字の違いを無視して探す */
const fold = (text: string) => text.normalize("NFKC").toLowerCase();

/** 絞り込んで並べる。同じ値の人は登録順 */
export function selectRows(rows: PlayerRow[], search: string, sort: PlayerSort): PlayerRow[] {
  const word = fold(search.trim());
  const found = rows.filter(
    (row) => fold(row.nickname).includes(word) || fold(row.teamName ?? "").includes(word),
  );
  // 回答率の分母は全員同じなので、回答した数で比べる
  const key: Record<PlayerSort, (row: PlayerRow) => number> = {
    rank: (row) => row.rank ?? 0,
    time: (row) => row.rank ?? 0,
    answered: (row) => row.answered,
    joined: () => 0,
  };
  // 合計の無い人（記録の無い正解がある人）は、同じ順位の中で最後
  const then = (a: PlayerRow, b: PlayerRow) =>
    sort !== "time"
      ? 0
      : a.time === undefined || b.time === undefined
        ? Number(a.time === undefined) - Number(b.time === undefined)
        : a.time - b.time;
  return found.sort((a, b) => key[sort](a) - key[sort](b) || then(a, b) || a.no - b.no);
}

/**
 * 一覧の中身が変わる出来事を表す文字列。変わったときだけ読み直す（無料枠のため）。
 * 同点決勝の発表と出し直しは、順位だけを変える
 */
export function playersKey(state: AdminState): string {
  return JSON.stringify([
    state.participantCount,
    state.questions.filter((question) => question.revealed).map((question) => question.number),
    state.tiebreakQuestions.map((question) => question.resultOrder),
  ]);
}
