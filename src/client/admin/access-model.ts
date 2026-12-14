/** アクセスの記録の画面（`/admin/access`）の集計。DOMに触れないのでテストできる。 */
import type { AccessCount, AccessKind } from "../../shared/protocol.js";

/** 期間の切り替え（今日を含む日数）。最長は記録の保存期間と揃える */
export const PERIODS = [1, 7, 30, 90] as const;

export type Totals = Record<AccessKind, number>;

export interface HourSummary {
  hour: number;
  totals: Totals;
}

export interface DaySummary {
  /** その日の0時（端末の時刻） */
  day: number;
  totals: Totals;
  /** 記録のある時間帯だけ。早い順 */
  hours: HourSummary[];
}

export interface EventAccess {
  /** 大会を指さないキーの間違いは空文字 */
  eventId: string;
  totals: Totals;
  lastAt: number;
}

const startOfDay = (at: number) => new Date(at).setHours(0, 0, 0, 0);

/** 今日を含む`days`日ぶんに絞る */
export function inPeriod(rows: readonly AccessCount[], days: number, now: number): AccessCount[] {
  const from = new Date(startOfDay(now));
  from.setDate(from.getDate() - (days - 1));
  return rows.filter((row) => row.hour >= from.getTime());
}

export function totalsOf(rows: readonly AccessCount[]): Totals {
  const totals: Totals = { join: 0, recover: 0, player: 0, screen: 0, admin: 0, auth_failed: 0 };
  for (const row of rows) totals[row.kind] += row.count;
  return totals;
}

function groupBy<K>(rows: readonly AccessCount[], key: (row: AccessCount) => K) {
  const groups = new Map<K, AccessCount[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return [...groups];
}

/** 記録のある日だけを新しい順に */
export function byDay(rows: readonly AccessCount[]): DaySummary[] {
  return groupBy(rows, (row) => startOfDay(row.hour))
    .sort(([a], [b]) => b - a)
    .map(([day, group]) => ({
      day,
      totals: totalsOf(group),
      hours: groupBy(group, (row) => row.hour)
        .sort(([a], [b]) => a - b)
        .map(([hour, inHour]) => ({ hour, totals: totalsOf(inHour) })),
    }));
}

/** 最後のアクセスが新しい順。大会を指さない記録は最後に置く */
export function byEvent(rows: readonly AccessCount[]): EventAccess[] {
  return groupBy(rows, (row) => row.eventId)
    .map(([eventId, group]) => ({
      eventId,
      totals: totalsOf(group),
      lastAt: Math.max(...group.map((row) => row.lastAt)),
    }))
    .sort((a, b) => Number(a.eventId === "") - Number(b.eventId === "") || b.lastAt - a.lastAt);
}

const WEEKDAYS = "日月火水木金土";

export function dayLabel(day: number): string {
  const date = new Date(day);
  return `${date.getMonth() + 1}/${date.getDate()}（${WEEKDAYS[date.getDay()]}）`;
}

export const hourLabel = (hour: number) => `${new Date(hour).getHours()}時台`;
