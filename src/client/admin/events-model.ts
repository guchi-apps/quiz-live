/** 大会の一覧画面（`/admin/events`）の表示の判定。DOMに触れないのでテストできる。 */
import type { EventSummary } from "../../shared/protocol.js";

/** 大会の状態。`live`は出題・発表などの途中（待機以外） */
export type EventStatus = "live" | "ready" | "setup" | "ended";

/** 件数の箱と絞り込み。`prep`は設定待ちと準備済みをまとめたもの */
export type EventFilter = "all" | "live" | "prep" | "ended";

export const FILTERS: readonly EventFilter[] = ["all", "live", "prep", "ended"];

export function statusOf(event: EventSummary): EventStatus {
  if (event.ended) return "ended";
  if (event.title === null) return "setup";
  return event.phase === "idle" ? "ready" : "live";
}

export function statusLabel(event: EventSummary): string {
  switch (statusOf(event)) {
    case "live":
      return `進行中 ${event.asked}/${event.questions}問`;
    case "ready":
      return "準備済み";
    case "setup":
      return "設定待ち";
    case "ended":
      return "終了";
  }
}

export function matchesFilter(event: EventSummary, filter: EventFilter): boolean {
  const status = statusOf(event);
  switch (filter) {
    case "all":
      return true;
    case "prep":
      return status === "setup" || status === "ready";
    default:
      return status === filter;
  }
}

export function countByFilter(events: readonly EventSummary[]): Record<EventFilter, number> {
  const counts: Record<EventFilter, number> = { all: 0, live: 0, prep: 0, ended: 0 };
  for (const filter of FILTERS) {
    counts[filter] = events.filter((event) => matchesFilter(event, filter)).length;
  }
  return counts;
}

/** 大会IDか大会名の一部で探す。大文字・小文字と前後の空白は区別しない */
export function visibleEvents(
  events: readonly EventSummary[],
  filter: EventFilter,
  query: string,
): EventSummary[] {
  const needle = query.trim().toLowerCase();
  return events.filter(
    (event) =>
      matchesFilter(event, filter) &&
      (needle === "" ||
        event.eventId.includes(needle) ||
        (event.title ?? "").toLowerCase().includes(needle)),
  );
}

/** 大会名の欄。設定が無い・削除済みは、その旨を出す */
export function titleText(event: EventSummary): string {
  if (event.title !== null) return event.title;
  return event.ended ? "（削除済み）" : "（設定がまだありません）";
}

/** 問題数と参加者数は、設定がある大会だけ出す */
export const hasDetails = (event: EventSummary) => event.title !== null;

const pad = (value: number) => String(value).padStart(2, "0");

/** 日時の表示。今日は「今日 19:41」、今年は「12/08 19:41」、それより前は年も付ける */
export function formatTime(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return `今日 ${time}`;
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  if (date.getFullYear() === today.getFullYear()) return `${day} ${time}`;
  return `${date.getFullYear()}/${day} ${time}`;
}

/** 「開く」の行き先。管理キーで入るので、アクセスキーは聞かれない */
export const eventPageUrl = (eventId: string) => `/admin/?event=${encodeURIComponent(eventId)}`;
