/** 大会の一覧画面（`/admin/events`）。管理キーでだけ開ける。 */
import type { EventListResult, EventSummary } from "../../shared/protocol.js";
import type { KeyValueStore } from "../common/connection.js";
import {
  countByFilter,
  eventPageUrl,
  FILTERS,
  formatTime,
  hasDetails,
  statusLabel,
  statusOf,
  titleText,
  visibleEvents,
  type EventFilter,
} from "./events-model.js";
import { adminStore } from "./model.js";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

/** 大会名は作成者が入力したものなので、`innerHTML`は使わない */
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) created.className = className;
  created.append(...children);
  return created;
}

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 司会用画面と同じ場所に管理キーを保存する（どちらかで入れれば両方で使える） */
const store = adminStore(localStore());

const HEADINGS: Record<EventFilter, string> = {
  all: "大会（新しい順）",
  live: "進行中の大会",
  prep: "設定待ち・準備済みの大会",
  ended: "終了した大会",
};

let events: EventSummary[] = [];
let filter: EventFilter = "all";
let loading = false;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string) {
  const box = element("toast");
  box.textContent = message;
  box.classList.add("failed");
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 5000);
}

function showLogin(error = "") {
  element("list-view").hidden = true;
  element("login-view").hidden = false;
  element("login-error").textContent = error;
  element<HTMLInputElement>("login-form").querySelector("input")?.focus();
}

type LoadResult = "ok" | "denied" | "failed";

async function load(key: string): Promise<LoadResult> {
  try {
    const response = await fetch("/api/events", {
      headers: { Authorization: `Bearer ${key}` },
      cache: "no-store",
    });
    if (response.status === 401) return "denied";
    if (!response.ok) return "failed";
    events = ((await response.json()) as EventListResult).events;
    return "ok";
  } catch {
    return "failed";
  }
}

const tag = (event: EventSummary) => node("span", `tag event-${statusOf(event)}`, statusLabel(event));
const openLink = (event: EventSummary) => {
  const link = node("a", "mini", "開く");
  link.href = eventPageUrl(event.eventId);
  return link;
};

function render() {
  const now = Date.now();
  const counts = countByFilter(events);
  for (const box of document.querySelectorAll<HTMLButtonElement>(".event-count")) {
    const name = box.dataset.filter as EventFilter;
    box.querySelector("strong")!.replaceChildren(String(counts[name]), node("span", "", "件"));
    box.setAttribute("aria-pressed", String(name === filter));
  }
  element("list-heading").textContent = HEADINGS[filter];

  const shown = visibleEvents(events, filter, element<HTMLInputElement>("search").value);
  element("event-rows").replaceChildren(
    ...shown.map((event) => {
      const details = hasDetails(event);
      const row = node(
        "tr",
        event.ended ? "dim" : "",
        node("td", "event-id", event.eventId),
        node("td", "grow", titleText(event)),
        node("td", "", tag(event)),
        node("td", "num", details ? String(event.questions) : "—"),
        node("td", "num", details ? `${event.participants}人` : "—"),
        node("td", "", formatTime(event.createdAt, now)),
        node("td", "", formatTime(event.updatedAt, now)),
        node("td", "", openLink(event)),
      );
      return row;
    }),
  );
  element("event-items").replaceChildren(
    ...shown.map((event) => {
      const details = hasDetails(event);
      const meta = details
        ? `${event.participants}人 · 最後の操作 ${formatTime(event.updatedAt, now)}`
        : event.ended
          ? `最後の操作 ${formatTime(event.updatedAt, now)}`
          : `作成 ${formatTime(event.createdAt, now)}`;
      return node(
        "li",
        event.ended ? "dim" : "",
        node("span", "event-title", titleText(event)),
        openLink(event),
        node("small", "", node("span", "event-id", event.eventId), " · ", tag(event)),
        node("small", "", meta),
      );
    }),
  );
  const empty = element("events-empty");
  empty.hidden = shown.length > 0;
  empty.textContent =
    events.length === 0
      ? "まだ大会がありません。この機能より前に作った大会は、次に設定を保存するか進行の操作をすると載ります。"
      : "当てはまる大会はありません。";
}

async function open(key: string): Promise<void> {
  if (loading) return;
  loading = true;
  const reload = element<HTMLButtonElement>("reload");
  reload.disabled = true;
  try {
    const result = await load(key);
    if (result === "denied") {
      if (store.key() === key) store.clearKey();
      showLogin("管理キーが違います");
      return;
    }
    if (result === "failed") {
      if (element("list-view").hidden) showLogin("一覧を読み込めませんでした。もう一度お試しください");
      else toast("一覧を読み込めませんでした。もう一度お試しください");
      return;
    }
    store.saveKey(key);
    element("login-view").hidden = true;
    element("list-view").hidden = false;
    render();
  } finally {
    loading = false;
    reload.disabled = false;
  }
}

element<HTMLFormElement>("login-form").addEventListener("submit", (submitted) => {
  submitted.preventDefault();
  const input = element<HTMLFormElement>("login-form").elements.namedItem("admin") as HTMLInputElement;
  const key = input.value.trim();
  if (key) void open(key);
});

element("reload").addEventListener("click", () => {
  const key = store.key();
  if (key) void open(key);
  else showLogin();
});

for (const box of document.querySelectorAll<HTMLButtonElement>(".event-count")) {
  box.addEventListener("click", () => {
    const name = box.dataset.filter as EventFilter;
    filter = FILTERS.includes(name) ? name : "all";
    render();
  });
}

element("search").addEventListener("input", render);

const saved = store.key();
if (saved) void open(saved);
else showLogin();
