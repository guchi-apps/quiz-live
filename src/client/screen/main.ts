/**
 * スクリーン画面（プロジェクター用）の入り口。`/screen/?event=<大会ID>`
 * `preview=1`は司会画面の小窓で、接続中のスクリーンの数に含めない。
 */
import type { ScreenState } from "../../shared/protocol.js";
import { adminStore } from "../admin/model.js";
import { connect, type KeyValueStore } from "../common/connection.js";
import { createCountdownSound, ENABLE_ERRORS } from "../common/sound.js";
import { cueOf } from "../common/sound-model.js";
import { applyTheme } from "../common/theme.js";
import { parseEventId } from "./logic.js";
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
  const screen = createScreen(viewport, { eventId, origin: location.origin });
  const preview = new URLSearchParams(location.search).get("preview") === "1";
  const sound = createCountdownSound();
  // 効果音は、司会用画面を開いたことのあるブラウザだけで鳴らせる。司会用画面の小窓では鳴らさない
  const keys = adminStore(localStore());
  if (!preview && keys.keyFor(eventId) !== null) setupSoundButton(eventId);

  function setupSoundButton(id: string) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sound-button";
    const show = (label: string) => {
      button.textContent = label;
      button.classList.toggle("on", sound.enabled);
    };
    show("🔇 音を出す");
    button.addEventListener("click", async () => {
      // 押した後のスペースキーなどで、もう一度切り替わらないようにする
      button.blur();
      if (sound.enabled) {
        sound.disable();
        return show("🔇 音を出す");
      }
      button.disabled = true;
      show("読み込み中…");
      const result = await sound.enable(id, keys.keyFor(id));
      button.disabled = false;
      show(result === "ok" ? "🔊 音あり" : ENABLE_ERRORS[result]);
    });
    document.body.append(button);
  }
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
      sound.update(cueOf(state));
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
