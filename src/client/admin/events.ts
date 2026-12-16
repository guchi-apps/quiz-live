/** 大会の一覧画面（`/admin/events`）。管理キーでだけ開ける。大会を作るためのキーもここで決める。 */
import {
  MAX_SOUND_BYTES,
  SOUND_ZERO_HEADER,
  type ApiResult,
  type CreateKeyRequest,
  type CreateKeyStatus,
  type EventListResult,
  type EventSummary,
  type SoundZeroRequest,
} from "../../shared/protocol.js";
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
function toast(message: string, failed = true) {
  const box = element("toast");
  box.textContent = message;
  box.classList.toggle("failed", failed);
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

/** 作成用のキーが決まっているか。読み込めなければ`null` */
let createKeyEnabled: boolean | null = null;

async function load(key: string): Promise<LoadResult> {
  try {
    const headers = { Authorization: `Bearer ${key}` };
    const response = await fetch("/api/events", { headers, cache: "no-store" });
    if (response.status === 401) return "denied";
    if (!response.ok) return "failed";
    events = ((await response.json()) as EventListResult).events;
    // キーが違うときに失敗が2回記録されないように、一覧で通ってから読む
    const keyResponse = await fetch("/api/create-key", { headers, cache: "no-store" });
    createKeyEnabled = keyResponse.ok
      ? ((await keyResponse.json()) as CreateKeyStatus).enabled
      : null;
    return "ok";
  } catch {
    return "failed";
  }
}

function renderCreateKey() {
  element("create-key-status").textContent =
    createKeyEnabled === null
      ? "決まっているかを読み込めませんでした。"
      : createKeyEnabled
        ? "決めてあります ✓ 新しいキーを入れると変えられます。"
        : "まだ決めていません。決めるまでは、管理者のキーでだけ大会を作れます。";
  element("create-key-save").textContent = createKeyEnabled ? "変える" : "決める";
  element("create-key-stop").hidden = !createKeyEnabled;
}

/** 作成用のキーを決める（`null`で止める） */
async function saveCreateKey(createKey: string | null): Promise<boolean> {
  const key = store.key();
  if (!key) {
    showLogin();
    return false;
  }
  try {
    const response = await fetch("/api/create-key", {
      method: createKey === null ? "DELETE" : "PUT",
      headers: { Authorization: `Bearer ${key}` },
      ...(createKey === null
        ? {}
        : { body: JSON.stringify({ createKey } satisfies CreateKeyRequest) }),
    });
    if (response.status === 401) {
      store.clearKey();
      showLogin("キーが違います");
      return false;
    }
    const result = (await response.json()) as ApiResult;
    if (!result.ok) {
      toast(result.error);
      return false;
    }
    createKeyEnabled = createKey !== null;
    renderCreateKey();
    toast(createKey === null ? "大会を作るためのキーを止めました" : "大会を作るためのキーを決めました", false);
    return true;
  } catch {
    toast("通信できませんでした。もう一度お試しください");
    return false;
  }
}

// ---- カウントダウンの効果音 ----

let soundUrl: string | null = null;

function showSound(sound: { blob: Blob; zeroMs: number } | null, status: string) {
  if (soundUrl) URL.revokeObjectURL(soundUrl);
  soundUrl = sound && URL.createObjectURL(sound.blob);
  element("sound-status").textContent = status;
  element("sound-registered").hidden = !sound;
  element("sound-delete").hidden = !sound;
  element("sound-choose").textContent = sound ? "別のMP3に差し替える" : "MP3を選んで登録";
  const player = element<HTMLAudioElement>("sound-player");
  if (soundUrl) player.src = soundUrl;
  else player.removeAttribute("src");
  if (sound) element<HTMLInputElement>("sound-zero").value = String(sound.zeroMs / 1000);
}

async function loadSound() {
  try {
    const response = await fetch("/api/sound", {
      headers: { Authorization: `Bearer ${store.key() ?? ""}` },
      cache: "no-store",
    });
    if (response.status === 404) return showSound(null, "まだ登録していません。");
    if (!response.ok) throw new Error(String(response.status));
    const blob = new Blob([await response.arrayBuffer()], { type: "audio/mpeg" });
    showSound({ blob, zeroMs: Number(response.headers.get(SOUND_ZERO_HEADER)) }, "登録してあります ✓");
  } catch {
    showSound(null, "登録してあるかを読み込めませんでした。「最新にする」でもう一度試せます。");
  }
}

async function changeSound(init: RequestInit, done: string): Promise<void> {
  const key = store.key();
  if (!key) return showLogin();
  try {
    const response = await fetch("/api/sound", { ...init, headers: { Authorization: `Bearer ${key}` } });
    if (response.status === 401) {
      store.clearKey();
      return showLogin("キーが違います");
    }
    const result = (await response.json()) as ApiResult;
    if (!result.ok) return toast(result.error);
    toast(done, false);
    await loadSound();
  } catch {
    toast("通信できませんでした。もう一度お試しください");
  }
}

element("sound-choose").addEventListener("click", () => element("sound-file").click());
element<HTMLInputElement>("sound-file").addEventListener("change", (event) => {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (file.size > MAX_SOUND_BYTES) return toast("ファイルが大きすぎます（1.5MBまで）");
  void changeSound({ method: "PUT", body: file }, "効果音を登録しました");
});
element<HTMLFormElement>("sound-zero-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const zeroMs = Math.round(element<HTMLInputElement>("sound-zero").valueAsNumber * 1000);
  void changeSound(
    { method: "PATCH", body: JSON.stringify({ zeroMs } satisfies SoundZeroRequest) },
    "位置を保存しました",
  );
});
element("sound-delete").addEventListener("click", () => {
  if (confirm("効果音を削除しますか？ すべての大会で鳴らなくなります")) {
    void changeSound({ method: "DELETE" }, "効果音を削除しました");
  }
});

const tag = (event: EventSummary, now: number) =>
  node("span", `tag event-${statusOf(event, now)}`, statusLabel(event, now));
const openLink = (event: EventSummary) => {
  const link = node("a", "mini", "開く");
  link.href = eventPageUrl(event.eventId);
  return link;
};

function render() {
  const now = Date.now();
  const counts = countByFilter(events, now);
  for (const box of document.querySelectorAll<HTMLButtonElement>(".event-count")) {
    const name = box.dataset.filter as EventFilter;
    box.querySelector("strong")!.replaceChildren(String(counts[name]), node("span", "", "件"));
    box.setAttribute("aria-pressed", String(name === filter));
  }
  element("list-heading").textContent = HEADINGS[filter];

  const shown = visibleEvents(events, filter, element<HTMLInputElement>("search").value, now);
  element("event-rows").replaceChildren(
    ...shown.map((event) => {
      const details = hasDetails(event);
      const row = node(
        "tr",
        event.ended ? "dim" : "",
        node("td", "event-id", event.eventId),
        node("td", "grow", titleText(event)),
        node("td", "", tag(event, now)),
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
        : `作成 ${formatTime(event.createdAt, now)}`;
      return node(
        "li",
        event.ended ? "dim" : "",
        node("span", "event-title", titleText(event)),
        openLink(event),
        node("small", "", node("span", "event-id", event.eventId), " · ", tag(event, now)),
        node("small", "", meta),
      );
    }),
  );
  const empty = element("events-empty");
  empty.hidden = shown.length > 0;
  empty.textContent =
    events.length === 0
      ? "まだ大会がありません。この機能より前に作った大会は、次に入力ページを開くか進行の操作をすると載ります。"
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
      showLogin("キーが違います");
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
    renderCreateKey();
    void loadSound();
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

element<HTMLFormElement>("create-key-form").addEventListener("submit", async (submitted) => {
  submitted.preventDefault();
  const form = submitted.currentTarget as HTMLFormElement;
  if (await saveCreateKey(String(new FormData(form).get("createKey")))) form.reset();
});

element("create-key-stop").addEventListener("click", () => {
  if (confirm("大会を作るためのキーを止めますか？ 渡した人は大会を作れなくなります（作った大会はそのまま使えます）")) {
    void saveCreateKey(null);
  }
});

const saved = store.key();
if (saved) void open(saved);
else showLogin();
