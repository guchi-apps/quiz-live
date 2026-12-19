/**
 * スクリーン画面（プロジェクター用）の入り口。`/screen/?event=<大会ID>`
 * `preview=1`は司会画面の小窓で、接続中のスクリーンの数に含めない。
 */
import type { ScreenState } from "../../shared/protocol.js";
import { adminStore } from "../admin/model.js";
import { connect, type KeyValueStore } from "../common/connection.js";
import { createEventSound, ENABLE_ERRORS, skippedMessage } from "../common/sound.js";
import { outdated } from "../player/model.js";
import { applyTheme } from "../common/theme.js";
import { parseEventId } from "./logic.js";
import { createScreen } from "./view.js";

const viewport = document.getElementById("viewport")!;

/** 設定の歯車を、最後の操作から出しておく時間 */
const SETTINGS_HIDE_MS = 4000;
const GEAR_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const eventId = parseEventId(location.search);

if (eventId !== null && new URLSearchParams(location.search).get("preview") === "next") {
  showNext(eventId);
} else if (eventId === null) {
  viewport.textContent = new URLSearchParams(location.search).has("event")
    ? "大会IDが正しくありません。URLを確かめてください。"
    : "大会IDが指定されていません。司会用画面の「スクリーン画面」から開いてください。";
} else {
  const screen = createScreen(viewport, { eventId, origin: location.origin });
  const preview = new URLSearchParams(location.search).get("preview") === "1";
  const sound = createEventSound();
  // 効果音は、司会用画面を開いたことのあるブラウザだけで鳴らせる。司会用画面の小窓では鳴らさない
  const keys = adminStore(localStore());
  if (!preview && keys.keyFor(eventId) !== null) setupSettings(eventId);
  /** 最初に受け取った状態の版 */
  let version: string | undefined;
  let updateButton: HTMLButtonElement | null = null;

  /**
   * 新しい版のコードにする。読み込み直すと全画面と効果音は解けて、人が操作するまで戻らないので、
   * どちらかを使っている間は勝手に読み込まず、ボタンを出す
   */
  function update() {
    if (!document.fullscreenElement && !sound.enabled) return location.reload();
    if (updateButton) return;
    updateButton = document.createElement("button");
    updateButton.type = "button";
    updateButton.className = "update-button";
    updateButton.textContent = "画面が更新されました（押すと読み込み直す）";
    updateButton.addEventListener("click", () => location.reload());
    document.body.append(updateButton);
  }

  /**
   * 効果音の切り替え。映す内容の邪魔をしないように、ふだんは何も出さず、
   * タップやマウス操作があったときだけ右下に歯車を出す
   */
  function setupSettings(id: string) {
    const gear = document.createElement("button");
    gear.type = "button";
    gear.className = "settings-button";
    gear.setAttribute("aria-label", "設定");
    gear.setAttribute("aria-expanded", "false");
    gear.innerHTML = GEAR_ICON;

    const panel = document.createElement("div");
    panel.className = "settings-panel";
    panel.hidden = true;
    const heading = document.createElement("p");
    heading.className = "settings-heading";
    heading.textContent = "設定";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "settings-row";
    toggle.setAttribute("role", "switch");
    const knob = document.createElement("span");
    knob.className = "settings-switch";
    toggle.append("効果音", knob);
    const message = document.createElement("p");
    message.className = "settings-message";
    message.setAttribute("role", "status");
    panel.append(heading, toggle, message);

    const show = (text = "") => {
      toggle.setAttribute("aria-checked", String(sound.enabled));
      message.textContent = text;
    };
    show();

    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    /** 歯車を出して、操作が止まってから少しして消す。小窓を開いている間は消さない */
    const wake = () => {
      clearTimeout(hideTimer);
      document.documentElement.classList.add("awake");
      hideTimer = setTimeout(() => {
        if (panel.hidden && !gear.matches(":focus-visible")) document.documentElement.classList.remove("awake");
      }, SETTINGS_HIDE_MS);
    };
    const open = (opened: boolean) => {
      panel.hidden = !opened;
      gear.setAttribute("aria-expanded", String(opened));
      wake();
    };

    // 押した後のスペースキーなどで、もう一度切り替わらないようにする（キーボードで押したときは残す）
    const release = (event: MouseEvent) => {
      if (event.detail > 0) (event.currentTarget as HTMLElement).blur();
    };
    gear.addEventListener("click", (event) => {
      release(event);
      open(panel.hidden);
    });
    toggle.addEventListener("click", async (event) => {
      release(event);
      if (sound.enabled) {
        sound.disable();
        connection.setSound(false);
        return show();
      }
      toggle.disabled = true;
      show("読み込み中…");
      const result = await sound.enable(id, keys.keyFor(id));
      toggle.disabled = false;
      if (result !== "ok") return show(ENABLE_ERRORS[result]);
      // 司会用画面に「スクリーンで音あり」と出す
      connection.setSound(true);
      show(sound.skipped.length === 0 ? "" : skippedMessage(sound.skipped));
    });

    addEventListener("pointermove", wake);
    addEventListener("pointerdown", (event) => {
      const target = event.target as Node;
      if (!panel.hidden && !panel.contains(target) && !gear.contains(target)) open(false);
      else wake();
    });
    addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !panel.hidden) open(false);
      else if (event.key === "Tab") wake();
    });
    document.body.append(panel, gear);
  }
  const connection = connect({
    eventId,
    role: "screen",
    preview,
    baseUrl: location.origin,
    // 同じブラウザで参加者として返事待ちになった回答を、読み込んで送らないようにする
    storage: null,
    onState: (state) => {
      if (outdated(version, state)) update();
      version ??= state.version;
      applyTheme(state.theme, localStore());
      screen.render(state as ScreenState);
      sound.update(state);
    },
    onStatus: (status) => screen.setReconnecting(status === "reconnecting"),
    onNotFound: () => {
      viewport.textContent = "大会がありません。URLを確かめてください。";
    },
  });

  addEventListener("online", () => connection.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") connection.wake();
  });
}

/**
 * 司会画面の「次の画面」。サーバーにはつながず、司会画面が組み立てて渡す状態を映す
 * （`src/client/admin/main.ts`）
 */
function showNext(id: string) {
  const screen = createScreen(viewport, { eventId: id, origin: location.origin, still: true });
  let shown = "";
  addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== parent) return;
    const data = event.data as { type?: unknown; state?: ScreenState } | null;
    if (data?.type !== "quiz-live:next-screen" || !data.state) return;
    const key = JSON.stringify(data.state);
    if (key === shown) return;
    shown = key;
    // 人数や正解の強調は足していく作りなので、内容が変わるたびに最初から組む
    screen.reset();
    applyTheme(data.state.theme, localStore());
    screen.render(data.state);
  });
}

addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "f" || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen();
});
