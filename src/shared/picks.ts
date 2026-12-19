/**
 * 複数選択・順番選択の問題（#248）の回答の表し方と数え方。サーバーと3画面で共用するので依存を持たない。
 *
 * 回答と正解は、選んだ番号（1始まり・1桁）を並べた整数で持つ（「回答の番号」）。1択の問題は番号そのもの。
 * - 複数選択: 選んだ番号を小さい順に並べる（1と3なら`13`）
 * - 順番選択: 選んだ順に並べる（2→4→3→1なら`2431`）
 *
 * 整数のままなので、保存（`answers.choice`）・通信・正誤の比較（`===`）は1択の問題と同じ仕組みで扱える。
 * 選択肢は4個までなので、番号は1桁に収まる。
 */

/** 答え方。`single`は今までの1択の問題（設定では`type`を省く） */
export type PickKind = "single" | "multi" | "order";

/** 複数選択・順番選択に使える選択肢の数 */
export const MIN_PICK_CHOICES = 3;

export interface PickQuestion {
  choices: readonly unknown[];
  type?: "multi" | "order";
  /** 複数選択で、正解の数を参加者に伝えない */
  hideCount?: true;
  answer: number;
}

export const pickKind = (question: { type?: "multi" | "order" }): PickKind => question.type ?? "single";

/** 番号の並びを回答の番号にする */
export const encodePicks = (picks: readonly number[]): number => picks.reduce((code, pick) => code * 10 + pick, 0);

/** 回答の番号を番号の並びに戻す（`13`→`[1, 3]`） */
export function decodePicks(code: number): number[] {
  if (!Number.isInteger(code) || code <= 0) return [];
  return String(code).split("").map(Number);
}

/**
 * 送られた回答の番号を、その問題の回答として確かめて整える。使えなければ`null`。
 * 複数選択は小さい順に並べ直す（押した順で同じ組み合わせが別の番号にならないように）
 */
export function normalizeCode(question: PickQuestion, code: number): number | null {
  const count = question.choices.length;
  const picks = decodePicks(code);
  if (picks.length === 0 || picks.some((pick) => pick < 1 || pick > count)) return null;
  if (new Set(picks).size !== picks.length) return null;
  const kind = pickKind(question);
  if (kind === "single") return picks.length === 1 ? code : null;
  if (kind === "order") return picks.length === count ? code : null;
  const required = requiredPicks(question);
  if (required !== null && picks.length !== required) return null;
  return encodePicks([...picks].sort((a, b) => a - b));
}

/** 参加者が選ぶ数。複数選択で数を伝える問題は正解の数、順番選択は選択肢の数。決まっていなければ`null` */
export function requiredPicks(question: PickQuestion): number | null {
  const kind = pickKind(question);
  if (kind === "single") return 1;
  if (kind === "order") return question.choices.length;
  return question.hideCount ? null : decodePicks(question.answer).length;
}

/** 回答の番号を、人が読む形にする（`1・3`、`2→4→3→1`）。`symbols`は選択肢の記号 */
export function formatCode(kind: PickKind, code: number, symbols?: readonly string[]): string {
  const picks = decodePicks(code).map((pick) => symbols?.[pick - 1] ?? String(pick));
  return picks.join(kind === "order" ? "→" : "・");
}

/**
 * 選択肢ごとの人数。1択は選んだ人数、複数選択はその選択肢を含めた人数、
 * 順番選択は1番目からその選択肢の位置まで順番通りに合っている人数（後の位置ほど減るか同じ）
 */
export function choiceCounts(question: PickQuestion, codes: Iterable<number>): number[] {
  const kind = pickKind(question);
  const counts = question.choices.map(() => 0);
  const answer = decodePicks(question.answer);
  for (const code of codes) {
    const picks = decodePicks(code);
    if (kind === "single") {
      if (picks.length === 1 && counts[picks[0]! - 1] !== undefined) counts[picks[0]! - 1]! += 1;
    } else if (kind === "multi") {
      for (const pick of picks) if (counts[pick - 1] !== undefined) counts[pick - 1]! += 1;
    } else {
      for (const [position, pick] of picks.entries()) {
        if (answer[position] !== pick) break;
        if (counts[pick - 1] !== undefined) counts[pick - 1]! += 1;
      }
    }
  }
  return counts;
}

export interface ComboCount {
  /** 回答の番号 */
  code: number;
  count: number;
}

/** 組み合わせ（順番選択は並び）ごとの人数。多い順、同じ人数なら番号の小さい順。回答の無いものは入れない */
export function comboCounts(codes: Iterable<number>): ComboCount[] {
  const counts = new Map<number, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code - b.code);
}

/** 正解した人数（完全一致） */
export function exactCount(question: PickQuestion, codes: Iterable<number>): number {
  let count = 0;
  for (const code of codes) if (code === question.answer) count += 1;
  return count;
}

/**
 * 順番選択の正解発表で、司会が押すたびに出す位置の数。1つずつ出し、最後の2つは同時に出す
 * （4択なら1→2→4、3択なら1→3）。`shown`は今出している数
 */
export function nextOrderShown(shown: number, count: number): number {
  const next = shown + 1;
  return next >= count - 1 ? count : next;
}

/** 順番選択の正解発表で、全部を出し終えるまでに押す回数 */
export const orderSteps = (count: number): number => Math.max(1, count - 1);

/** 画面へ送る答え方（`PickRule`）。1択の問題は`undefined` */
export function pickRule(
  question: PickQuestion,
): { kind: "multi"; count: number | null } | { kind: "order" } | undefined {
  const kind = pickKind(question);
  if (kind === "single") return undefined;
  return kind === "order" ? { kind } : { kind, count: requiredPicks(question) };
}
