/**
 * 足切り（セクションの得点による脱落）の条件。
 * 司会画面の人数の下見とサーバーの判定で、同じ計算を使う。
 */

/** `points`は「`value`点以上なら通過」、`percent`は「下位`value`%が脱落」 */
export type CutRule = { type: "points"; value: number } | { type: "percent"; value: number };

/** 問題の後に置く、セクションの区切り。`live`は条件を当日に司会が決める */
export type CutSetting = { type: "live" } | CutRule;

/** 通過の条件に使える点数の上限（200問 × 100点） */
export const MAX_CUT_POINTS = 20_000;

/**
 * 条件を、通過に必要なセクションの得点にする。
 * 割合は、下から数えてその割合の位置にいる人の点を境にする（同点の人は落とさない）
 */
export function passingScore(scores: readonly number[], rule: CutRule): number {
  if (rule.type === "points") return rule.value;
  if (scores.length === 0) return 0;
  const sorted = [...scores].sort((a, b) => a - b);
  return sorted[Math.floor((scores.length * rule.value) / 100)] ?? sorted[sorted.length - 1]!;
}

/** その条件で勝ち残る人数と、脱落する人数 */
export function cutCounts(scores: readonly number[], rule: CutRule) {
  const minScore = passingScore(scores, rule);
  const survivors = scores.filter((score) => score >= minScore).length;
  return { minScore, survivors, eliminated: scores.length - survivors };
}
