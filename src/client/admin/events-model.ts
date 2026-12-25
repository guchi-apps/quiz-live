/** 大会の一覧画面（`/admin/events`）の表示の判定。DOMに触れないのでテストできる。 */
import type { EventSummary } from "../../shared/protocol.js";

/**
 * 大会の状態。`live`は出題を始めて最後の操作から24時間以内、`done`はそれを過ぎた大会
 * （データを削除しないまま終えた大会）、`ended`はデータを削除した大会
 */
export type EventStatus = "live" | "done" | "ready" | "setup" | "ended";

/** 件数の箱と絞り込み。`prep`は設定待ちと準備済み、`ended`は実施済みと削除済みをまとめたもの */
export type EventFilter = "all" | "live" | "prep" | "ended";

export const FILTERS: readonly EventFilter[] = ["all", "live", "prep", "ended"];

/** 最後の操作からこれだけたった大会は、進行中に数えない */
export const LIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function statusOf(event: EventSummary, now: number): EventStatus {
  if (event.ended) return "ended";
  if (event.title === null) return "setup";
  const started = event.phase !== "idle" || event.asked > 0;
  if (!started) return "ready";
  return event.updatedAt !== null && now - event.updatedAt < LIVE_WINDOW_MS ? "live" : "done";
}

export function statusLabel(event: EventSummary, now: number): string {
  switch (statusOf(event, now)) {
    case "live":
      return `進行中 ${event.asked}/${event.questions}問`;
    case "done":
      return "実施済み";
    case "ready":
      return "準備済み";
    case "setup":
      return "設定待ち";
    case "ended":
      return "終了（削除済み）";
  }
}

export function matchesFilter(event: EventSummary, filter: EventFilter, now: number): boolean {
  const status = statusOf(event, now);
  switch (filter) {
    case "all":
      return true;
    case "live":
      return status === "live";
    case "prep":
      return status === "setup" || status === "ready";
    case "ended":
      return status === "done" || status === "ended";
  }
}

export function countByFilter(
  events: readonly EventSummary[],
  now: number,
): Record<EventFilter, number> {
  const counts: Record<EventFilter, number> = { all: 0, live: 0, prep: 0, ended: 0 };
  for (const filter of FILTERS) {
    counts[filter] = events.filter((event) => matchesFilter(event, filter, now)).length;
  }
  return counts;
}

/** 大会IDか大会名の一部で探す。大文字・小文字と前後の空白は区別しない */
export function visibleEvents(
  events: readonly EventSummary[],
  filter: EventFilter,
  query: string,
  now: number,
): EventSummary[] {
  const needle = query.trim().toLowerCase();
  return events.filter(
    (event) =>
      matchesFilter(event, filter, now) &&
      (needle === "" ||
        event.eventId.includes(needle) ||
        (event.title ?? "").toLowerCase().includes(needle)),
  );
}

/** 大会名の欄。設定が無い・大会名が分からない削除済みは、その旨を出す */
export function titleText(event: EventSummary): string {
  if (event.title !== null) return event.title;
  return event.ended ? "（大会名は残っていません）" : "（設定がまだありません）";
}

/** 問題数と参加者数は、設定がある大会だけ出す */
export const hasDetails = (event: EventSummary) => event.title !== null;

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * 日時の表示。今日は「今日 19:41」、今年は「12/08 19:41」、それより前は年も付ける。
 * 時刻が分からない（この機能より前に作った大会の作成日時・最後の操作）ときは「不明」
 */
export function formatTime(at: number | null, now: number): string {
  if (at === null) return "不明";
  const date = new Date(at);
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return `今日 ${time}`;
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  if (date.getFullYear() === today.getFullYear()) return `${day} ${time}`;
  return `${date.getFullYear()}/${day} ${time}`;
}

/** 「開く」の行き先。管理者キーで入るので、アクセスキーは聞かれない */
export const eventPageUrl = (eventId: string) => `/admin/?event=${encodeURIComponent(eventId)}`;

/**
 * 効果音の登録・削除・位置の変更への応答を、成功か利用者へ出す文言にする。
 * サーバーの手前（Cloudflare）が返すJSONでない応答も、通信の失敗とは分けて状態コードを添える
 */
export function soundChangeResult(status: number, text: string): { ok: true } | { ok: false; error: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (typeof body === "object" && body !== null && "ok" in body) {
    if (body.ok === true) return { ok: true };
    if ("error" in body && typeof body.error === "string") return { ok: false, error: body.error };
  }
  if (status === 413) return { ok: false, error: "ファイルが大きすぎます（1.5MBまで）" };
  return { ok: false, error: `サーバーが受け付けませんでした（${status}）。もう一度お試しください` };
}
