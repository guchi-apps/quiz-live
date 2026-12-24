/** アクセスの記録の画面（`/admin/access`）。管理者キーでだけ開ける。 */
import type { AccessLogResult } from "../../shared/protocol.js";
import type { KeyValueStore } from "../common/connection.js";
import {
  byDay,
  byEvent,
  dayLabel,
  hourLabel,
  inPeriod,
  totalsOf,
  type DaySummary,
  type EventAccess,
  type Totals,
} from "./access-model.js";
import { formatTime } from "./events-model.js";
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

/** 司会用画面と同じ場所に管理者キーを保存する（どちらかで入れれば両方で使える） */
const store = adminStore(localStore());

let log: AccessLogResult = { ok: true, counts: [], titles: {} };
let period = 7;
/** 時間帯を開いている日。`undefined`は一番新しい日を開く */
let openDay: number | null | undefined;
let loading = false;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string) {
  const box = element("toast");
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 5000);
}

function showLogin(error = "") {
  element("log-view").hidden = true;
  element("login-view").hidden = false;
  element("login-error").textContent = error;
  element<HTMLInputElement>("login-form").querySelector("input")?.focus();
}

const countText = (value: number, className = "") =>
  node("span", value === 0 ? "zero" : className, String(value));
const failedText = (value: number) => countText(value, "access-ng");
const numberCell = (content: Node | string) => node("td", "num", content);

const dayCells = (totals: Totals) => [
  numberCell(countText(totals.join)),
  numberCell(countText(totals.player)),
  numberCell(countText(totals.screen)),
  numberCell(countText(totals.admin)),
  numberCell(failedText(totals.auth_failed)),
];

/** 日付を押して時間帯を開く・閉じる */
function dayButton(day: DaySummary, open: boolean) {
  const button = node("button", "day-toggle", `${open ? "▾" : "▸"} ${dayLabel(day.day)}`);
  button.type = "button";
  button.dataset.day = String(day.day);
  button.setAttribute("aria-expanded", String(open));
  button.addEventListener("click", () => {
    openDay = open ? null : day.day;
    render();
    // 描き直しで外れたフォーカスを、押した日付へ戻す（表と一覧のうち、見えている方）
    for (const next of document.querySelectorAll<HTMLButtonElement>(`[data-day="${day.day}"]`)) {
      if (next.offsetParent) next.focus();
    }
  });
  return button;
}

const eventName = (eventId: string) =>
  eventId === ""
    ? "大会を作るキー・管理者キーの画面"
    : (log.titles[eventId] ?? "（大会名はありません）");

function eventRow(entry: EventAccess, now: number) {
  const { eventId, totals } = entry;
  return node(
    "tr",
    "",
    node("td", "event-id", eventId || "（大会以外）"),
    node("td", "grow", eventName(eventId)),
    numberCell(eventId ? countText(totals.join) : "—"),
    numberCell(eventId ? countText(totals.player) : "—"),
    numberCell(failedText(totals.auth_failed)),
    node("td", "", formatTime(entry.lastAt, now)),
  );
}

function eventItem(entry: EventAccess, now: number) {
  const { eventId, totals } = entry;
  return node(
    "li",
    "",
    node("b", "", eventName(eventId)),
    node("small", "event-id", eventId || "（大会以外）"),
    node(
      "small",
      "",
      eventId ? `登録 ${totals.join}人 · 接続 ${totals.player}回 · ` : "",
      "失敗 ",
      failedText(totals.auth_failed),
      "回",
    ),
    node("small", "", `最後のアクセス ${formatTime(entry.lastAt, now)}`),
  );
}

function render() {
  const now = Date.now();
  const rows = inPeriod(log.counts, period, now);
  const totals = totalsOf(rows);
  for (const button of document.querySelectorAll<HTMLButtonElement>("#periods button")) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.days) === period));
  }
  for (const box of document.querySelectorAll<HTMLElement>("[data-total]")) {
    const kind = box.dataset.total as keyof Totals;
    box.firstChild!.textContent = String(totals[kind]);
  }
  element("total-recover").textContent = `ほかに復帰 ${totals.recover}回`;

  const days = byDay(rows);
  const opened = openDay === undefined ? days[0]?.day : openDay;
  element("day-rows").replaceChildren(
    ...days.flatMap((day) => {
      const open = day.day === opened;
      const row = node(
        "tr",
        open ? "current" : "",
        node("td", "grow", dayButton(day, open)),
        ...dayCells(day.totals),
      );
      const hours = open
        ? day.hours.map((hour) =>
            node(
              "tr",
              "hour-row",
              node("td", "grow", hourLabel(hour.hour)),
              ...dayCells(hour.totals),
            ),
          )
        : [];
      return [row, ...hours];
    }),
  );
  element("day-items").replaceChildren(
    ...days.map((day) => {
      const open = day.day === opened;
      const { join, player, screen, admin, auth_failed: failed } = day.totals;
      const hours = open
        ? day.hours.map((hour) =>
            node(
              "small",
              "hour-row",
              `${hourLabel(hour.hour)}：登録 ${hour.totals.join} · 接続 ${hour.totals.player} · ` +
                `スクリーン ${hour.totals.screen} · 司会 ${hour.totals.admin} · 失敗 ${hour.totals.auth_failed}`,
            ),
          )
        : [];
      return node(
        "li",
        open ? "current" : "",
        dayButton(day, open),
        node("small", "", `登録 ${join}人 · 接続 ${player}回 · スクリーン ${screen}回`),
        node("small", "", `司会 ${admin}回 · 失敗 `, failedText(failed), "回"),
        ...hours,
      );
    }),
  );

  const events = byEvent(rows);
  element("event-rows").replaceChildren(...events.map((entry) => eventRow(entry, now)));
  element("event-items").replaceChildren(...events.map((entry) => eventItem(entry, now)));

  for (const id of ["days-empty", "events-empty"]) element(id).hidden = rows.length > 0;
  for (const table of document.querySelectorAll<HTMLTableElement>(".access-page table")) {
    table.classList.toggle("no-rows", rows.length === 0);
  }
}

async function open(key: string): Promise<void> {
  if (loading) return;
  loading = true;
  const reload = element<HTMLButtonElement>("reload");
  reload.disabled = true;
  const failed = () => {
    const message = "記録を読み込めませんでした。もう一度お試しください";
    if (element("log-view").hidden) showLogin(message);
    else toast(message);
  };
  try {
    const response = await fetch("/api/access", {
      headers: { Authorization: `Bearer ${key}` },
      cache: "no-store",
    });
    if (response.status === 401) {
      if (store.key() === key) store.clearKey();
      showLogin("管理者キーが違います");
      return;
    }
    if (!response.ok) return failed();
    log = (await response.json()) as AccessLogResult;
    store.saveKey(key);
    element("login-view").hidden = true;
    element("log-view").hidden = false;
    render();
  } catch {
    failed();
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

for (const button of document.querySelectorAll<HTMLButtonElement>("#periods button")) {
  button.addEventListener("click", () => {
    period = Number(button.dataset.days);
    render();
  });
}

const saved = store.key();
if (saved) void open(saved);
else showLogin();
