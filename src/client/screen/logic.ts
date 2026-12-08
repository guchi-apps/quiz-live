/** スクリーン画面のうち、DOMを使わない計算。テストできるように分けている。 */
import type { TiebreakEntry, TiebreakResult, TiebreakView } from "../../shared/protocol.js";

/** 残り時間の電飾の数 */
export const TIMER_LAMPS = 30;
/** 残りがこの秒数以下になったら、電飾と数字を赤くする */
export const TIMER_LOW_SECONDS = 5;
/** ランキングの1列に並べる行数 */
export const RANKING_ROWS = 5;

export function timerView(remainingMs: number, seconds: number) {
  const left = Math.max(0, remainingMs);
  const number = Math.ceil(left / 1000);
  return {
    number,
    lit: Math.min(TIMER_LAMPS, Math.ceil((left / (seconds * 1000)) * TIMER_LAMPS)),
    low: number <= TIMER_LOW_SECONDS,
  };
}

/** 正解率の分母は、その問題に回答した人。回答が無ければ`rate`は`null` */
export function revealStats(counts: number[], answer: number) {
  const answered = counts.reduce((sum, count) => sum + count, 0);
  const max = Math.max(0, ...counts);
  return {
    answered,
    rate: answered === 0 ? null : Math.round(((counts[answer - 1] ?? 0) / answered) * 100),
    /** 棒の高さ（最も多い選択肢が100） */
    heights: counts.map((count) => (max === 0 ? 0 : (count / max) * 100)),
  };
}

export function joinUrl(origin: string, eventId: string, teamCode: string | null): string {
  const base = `${origin}/e/${eventId}`;
  return teamCode === null ? base : `${base}/t/${teamCode}`;
}

/** `?event=<大会ID>`。指定が無ければ`demo`、使えない文字があれば`null` */
export function parseEventId(search: string): string | null {
  const value = new URLSearchParams(search).get("event") ?? "demo";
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

/** チームの平均点は小数になる */
export const formatScore = (score: number) => String(Math.round(score * 100) / 100);

/** 同点決勝の結果の1列に並べる行数 */
export const TIEBREAK_ROWS = 5;

/** 「1位 2人・3位 3人」 */
export const tiebreakTargets = (groups: TiebreakView["groups"]) =>
  groups.map((group) => `${group.rank}位 ${group.count}人`).join("・");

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
