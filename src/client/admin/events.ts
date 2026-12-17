/** 大会の一覧画面（`/admin/events`）。管理キーでだけ開ける。 */
import {
  MAX_SOUND_BYTES,
  SOUND_KINDS,
  SOUND_ZERO_HEADER,
  soundSeconds,
  type EventListResult,
  type EventSummary,
  type SoundKind,
  type SoundListResult,
  type SoundZeroRequest,
} from "../../shared/protocol.js";
import type { KeyValueStore } from "../common/connection.js";
import {
  countByFilter,
  eventPageUrl,
  FILTERS,
  formatTime,
  hasDetails,
  soundChangeResult,
  statusLabel,
  statusOf,
  titleText,
  visibleEvents,
  type EventFilter,
} from "./events-model.js";
import { adminStore } from "./model.js";
import { createSoundTuner } from "./sound-tuner.js";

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

async function load(key: string): Promise<LoadResult> {
  try {
    const headers = { Authorization: `Bearer ${key}` };
    const response = await fetch("/api/events", { headers, cache: "no-store" });
    if (response.status === 401) return "denied";
    if (!response.ok) return "failed";
    events = ((await response.json()) as EventListResult).events;
    return "ok";
  } catch {
    return "failed";
  }
}

// ---- 効果音 ----

const SOUND_LABELS: Record<SoundKind, { tab: string; name: string }> = {
  countdown10: { tab: "10秒", name: "10秒のカウントダウン" },
  countdown15: { tab: "15秒", name: "15秒のカウントダウン" },
  countdown20: { tab: "20秒", name: "20秒のカウントダウン" },
  question: { tab: "出題", name: "問題を出す時の音" },
  counts: { tab: "回答人数", name: "回答人数を出す時の音" },
  answer: { tab: "正解", name: "正解を出す時の音" },
};

/** 登録・試聴する種類 */
let soundKind: SoundKind = "countdown10";
let registeredSounds = new Set<SoundKind>();
/** 読み込み中に種類を切り替えたら、古い結果を捨てる */
let soundGeneration = 0;

const soundUrl = (kind: SoundKind) => `/api/sound?kind=${kind}`;

const tuner = createSoundTuner((zeroMs) =>
  changeSound(
    soundKind,
    { method: "PATCH", body: JSON.stringify({ zeroMs } satisfies SoundZeroRequest) },
    "開始時刻を保存しました",
  ),
);

const soundTabs = SOUND_KINDS.map((kind) => {
  const button = node("button");
  button.type = "button";
  button.addEventListener("click", () => {
    soundKind = kind;
    void loadSound();
  });
  return { kind, button };
});
element("sound-kinds").replaceChildren(...soundTabs.map((tab) => tab.button));

function renderSoundTabs() {
  for (const { kind, button } of soundTabs) {
    button.textContent = `${SOUND_LABELS[kind].tab}${registeredSounds.has(kind) ? " ✓" : ""}`;
    button.setAttribute("aria-pressed", String(kind === soundKind));
  }
}

function showSound(sound: { blob: Blob; zeroMs: number } | null, status: string) {
  element("sound-status").textContent = `${SOUND_LABELS[soundKind].name}：${status}`;
  element("sound-registered").hidden = !sound;
  element("sound-delete").hidden = !sound;
  element("sound-choose").textContent = sound ? "別のMP3に差し替える" : "MP3を選んで登録";
  void tuner.load(sound && { ...sound, seconds: soundSeconds(soundKind) });
}

async function loadSound() {
  const kind = soundKind;
  const mine = ++soundGeneration;
  const init: RequestInit = {
    headers: { Authorization: `Bearer ${store.key() ?? ""}` },
    cache: "no-store",
  };
  renderSoundTabs();
  // 前の種類の音を、切り替えた先のものとして操作できないようにする
  showSound(null, "読み込んでいます…");
  try {
    const listed = await fetch("/api/sounds", init);
    if (!listed.ok) throw new Error(String(listed.status));
    const { sounds } = (await listed.json()) as SoundListResult;
    const response = sounds.includes(kind) ? await fetch(soundUrl(kind), init) : null;
    if (response && !response.ok) throw new Error(String(response.status));
    const sound = response && {
      blob: new Blob([await response.arrayBuffer()], { type: "audio/mpeg" }),
      zeroMs: Number(response.headers.get(SOUND_ZERO_HEADER)),
    };
    if (mine !== soundGeneration) return;
    registeredSounds = new Set(sounds);
    renderSoundTabs();
    showSound(sound, sound ? "登録してあります ✓" : "まだ登録していません。");
  } catch {
    if (mine !== soundGeneration) return;
    showSound(null, "登録してあるかを読み込めませんでした。「最新にする」でもう一度試せます。");
  }
}

async function changeSound(kind: SoundKind, init: RequestInit, done: string): Promise<void> {
  const key = store.key();
  if (!key) return showLogin();
  try {
    const response = await fetch(soundUrl(kind), { ...init, headers: { Authorization: `Bearer ${key}` } });
    if (response.status === 401) {
      store.clearKey();
      return showLogin("キーが違います");
    }
    const result = soundChangeResult(response.status, await response.text());
    if (!result.ok) return toast(result.error);
    toast(done, false);
    await loadSound();
  } catch (error) {
    // 次に調べるときの手掛かりに、例外の種類を添える
    toast(`通信できませんでした（${errorName(error)}）。電波のよい場所で、もう一度お試しください`);
  }
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "不明");

/** ファイルを選び始めたときの種類。選んでいる間に切り替えても、そちらへは登録しない */
let choosingKind: SoundKind = soundKind;
element("sound-choose").addEventListener("click", () => {
  choosingKind = soundKind;
  element("sound-file").click();
});
element<HTMLInputElement>("sound-file").addEventListener("change", (event) => {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  const kind = choosingKind;
  if (!file) return;
  if (file.size > MAX_SOUND_BYTES) {
    input.value = "";
    return toast("ファイルが大きすぎます（1.5MBまで）");
  }
  // iPhoneのSafariは、選択を空にすると選んだファイル（一時コピー）を読めなくなる。
  // 送る前に中身を読み切ってから、同じファイルを選び直せるように空にする（#230）
  void file.arrayBuffer().then(
    (data) => {
      input.value = "";
      void changeSound(kind, { method: "PUT", body: data }, "効果音を登録しました");
    },
    (error: unknown) => {
      input.value = "";
      toast(`ファイルを読み込めませんでした（${errorName(error)}）。端末に保存してから選び直してください`);
    },
  );
});
element("sound-delete").addEventListener("click", () => {
  const kind = soundKind;
  if (confirm(`${SOUND_LABELS[kind].name}を削除しますか？ すべての大会で鳴らなくなります`)) {
    void changeSound(kind, { method: "DELETE" }, "効果音を削除しました");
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

const saved = store.key();
if (saved) void open(saved);
else showLogin();
