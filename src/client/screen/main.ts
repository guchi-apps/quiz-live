/**
 * スクリーン画面（プロジェクター用）の入り口。`/screen/?event=<大会ID>`
 * `preview=1`は司会画面の小窓で、接続中のスクリーンの数に含めない。
 */
import type { ScreenState } from "../../shared/protocol.js";
import { connect, type KeyValueStore } from "../common/connection.js";
import { applyTheme } from "../common/theme.js";
import { parseEventId } from "./logic.js";
import { createSound } from "./sound.js";
import { createScreen } from "./view.js";

const viewport = document.getElementById("viewport")!;

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const eventId = parseEventId(location.search);

if (eventId === null) {
  viewport.textContent = new URLSearchParams(location.search).has("event")
    ? "大会IDが正しくありません。URLを確かめてください。"
    : "大会IDが指定されていません。司会用画面の「スクリーン画面」から開いてください。";
} else {
  const preview = new URLSearchParams(location.search).get("preview") === "1";
  const screen = createScreen(viewport, {
    eventId,
    origin: location.origin,
    // 司会画面の小窓では鳴らさない（会場のスクリーンと二重に鳴るため）
    sound: preview ? undefined : createSound(document.body),
  });
  const connection = connect({
    eventId,
    role: "screen",
    preview,
    baseUrl: location.origin,
    // 同じブラウザで参加者として返事待ちになった回答を、読み込んで送らないようにする
    storage: null,
    onState: (state) => {
      applyTheme(state.theme, localStore());
      screen.render(state as ScreenState);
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

addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "f" || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen();
});
