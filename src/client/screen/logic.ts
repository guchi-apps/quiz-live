/** スクリーン画面のうち、DOMを使わない計算。テストできるように分けている。 */
import type { CutView, PickRule, RevealView, TiebreakEntry, TiebreakResult, TiebreakView } from "../../shared/protocol.js";
import { TIMER_LOW_SECONDS } from "../common/seconds.js";

export { TIMER_LOW_SECONDS };

/** 残り時間の輪の区切りは、これより多くしない（細かくなりすぎるため） */
const TIMER_MAX_SEGMENTS = 30;
/** 1区切りの秒数の候補。制限時間の上限（600秒）は20秒で30区切りに収まる */
const TIMER_UNITS = [1, 2, 5, 10];
/** ランキングの1列に並べる行数 */
export const RANKING_ROWS = 5;

/** 30秒以下は1区切り1秒。超える分は1区切りの秒数を大きくする */
export function timerSegments(seconds: number) {
  const unit = TIMER_UNITS.find((value) => seconds <= value * TIMER_MAX_SEGMENTS) ?? 20;
  return { unit, count: Math.ceil(seconds / unit) };
}

export function timerView(remainingMs: number, seconds: number) {
  // 数え始める前の「ため」の間は、制限時間の秒数のままにする
  const number = Math.min(seconds, Math.ceil(Math.max(0, remainingMs) / 1000));
  const { unit, count } = timerSegments(seconds);
  return {
    number,
    lit: Math.min(count, Math.ceil(number / unit)),
    low: number <= TIMER_LOW_SECONDS,
  };
}

/** 正解率の分母は、その問題に回答した人。回答が無ければ`rate`は`null`（司会画面で使う） */
export function revealStats(counts: number[], answer: number) {
  const answered = counts.reduce((sum, count) => sum + count, 0);
  return {
    answered,
    rate: answered === 0 ? null : Math.round(((counts[answer - 1] ?? 0) / answered) * 100),
  };
}

export function joinUrl(origin: string, eventId: string, teamCode: string | null): string {
  const base = `${origin}/e/${eventId}`;
  return teamCode === null ? base : `${base}/t/${teamCode}`;
}

/** `?event=<大会ID>`。指定が無いか、使えない文字があれば`null` */
export function parseEventId(search: string): string | null {
  const value = new URLSearchParams(search).get("event") ?? "";
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : null;
}

/** チーム戦の待機画面で、1画面に並べるチームの数。超える分は切り替えて出す */
export const TEAMS_PER_PAGE = 12;

/** チーム戦の待機画面で、QRコードを並べる行数・列数・1個の大きさ（1920×1080上のpx） */
export function teamQrLayout(teams: number) {
  const shown = Math.min(teams, TEAMS_PER_PAGE);
  const rows = shown <= 4 ? 1 : 2;
  const columns = Math.max(1, Math.ceil(shown / rows));
  const cardWidth = (1776 - 32 * (columns - 1)) / columns;
  const cardHeight = (720 - 32 * (rows - 1)) / rows;
  const size = Math.floor(Math.min(420, cardWidth - 48, cardHeight - 150));
  return { rows, columns, size };
}

export function paginate<T>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    pages.push(items.slice(start, start + size));
  }
  return pages;
}

/** 足切りの通過の条件。どの問題も1点なら問題数で言う */
export function cutCondition({ from, to, max, minScore }: CutView): string {
  const questions = to - from + 1;
  return `${max === questions ? `${questions}問中` : `${max}点満点中`} ${minScore}点以上で通過`;
}

/** チームの平均点は小数になる */
export const formatScore = (score: number) => String(Math.round(score * 100) / 100);

/** 同点決勝の結果の1列に並べる行数 */
export const TIEBREAK_ROWS = 5;

/** 「1位 2人・3位 3人」。チーム戦は`unit`を「チーム」にする */
export const tiebreakTargets = (groups: TiebreakView["groups"], unit = "人") =>
  groups.map((group) => `${group.rank}位 ${group.count}${unit}`).join("・");

export interface TiebreakColumn {
  /** 組が並んでいた順位 */
  rank: number;
  entries: TiebreakEntry[];
  /** この列の後に、載せきれない人がいる */
  others: number;
}

/** 同点決勝の結果を、組ごとに1列`rows`人までの列へ分ける */
export function tiebreakColumns(
  groups: TiebreakResult["groups"],
  rows = TIEBREAK_ROWS,
): TiebreakColumn[] {
  return groups.flatMap((group) => {
    const pages = paginate(group.entries, rows);
    return pages.map((entries, index) => ({
      rank: group.rank,
      entries,
      others: index === pages.length - 1 ? group.count - group.entries.length : 0,
    }));
  });
}

/** これより長い問題文は、右のパネルに縦書きせず、左に横書きする */
export const VERTICAL_QUESTION_MAX = 36;

export const isVerticalQuestion = (text: string) =>
  [...text].length <= VERTICAL_QUESTION_MAX && !text.includes("\n");

/** 縦書きの文章を、立てて組む部分（2桁までの数字と「!?」）とそのほかに分ける */
export function verticalRuns(text: string): { text: string; upright: boolean }[] {
  return text
    .split(/([0-9]+(?:[.,][0-9]+)*|[!?]{2})/)
    .map((run, index) => ({ text: run, upright: index % 2 === 1 && run.length <= 2 }))
    .filter((run) => run.text !== "");
}

/** 答え方の札の文言（複数選択・順番選択） */
export function pickLabel(rule: PickRule): string {
  if (rule.kind === "order") return "順番に選ぶ";
  return rule.count === null ? "複数選択" : `複数選択・${rule.count}つ選ぶ`;
}

/** スクリーンの組み合わせの板に並べる数（上位とその他） */
export const COMBO_ROWS = 5;

export type ComboSlot =
  | { kind: "combo"; code: number; count: number; rank: number | null; right: boolean }
  | { kind: "others"; kinds: number; count: number };

/**
 * 組み合わせの板の枠。上位`COMBO_ROWS`つと「その他」の順。正解が上位に入っていなければ、
 * 強調した後は「その他」の枠を正解の行にする（強調の前は「その他」に含めて出す）
 */
export function comboSlots(
  reveal: Pick<RevealView, "answer" | "combos" | "others">,
  highlighted: boolean,
): ComboSlot[] {
  const combos = reveal.combos ?? [];
  const top = combos.slice(0, COMBO_ROWS);
  const extra = combos.slice(COMBO_ROWS);
  const slots: ComboSlot[] = top.map((combo, index) => ({
    kind: "combo",
    ...combo,
    rank: index + 1,
    right: highlighted && combo.code === reveal.answer,
  }));
  const others = reveal.others ?? { kinds: 0, count: 0 };
  const correct = extra.find((combo) => combo.code === reveal.answer);
  if (highlighted && correct) {
    slots.push({ kind: "combo", ...correct, rank: null, right: true });
  } else {
    const kinds = others.kinds + extra.length;
    const count = others.count + extra.reduce((sum, combo) => sum + combo.count, 0);
    if (kinds > 0) slots.push({ kind: "others", kinds, count });
  }
  return slots;
}
