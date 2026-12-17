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
  if (!preview && keys.keyFor(eventId) !== null) setupSoundButton(eventId);
  /** 最初に受け取った状態の版 */
  let version: string | undefined;
  let updateButton: HTMLButtonElement | null = null;

  /**
   * 新しい版のコードにする。読み込み直すと全画面と「音を出す」は解けて、人が押すまで戻らないので、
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

  function setupSoundButton(id: string) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sound-button";
    let dimTimer: ReturnType<typeof setTimeout> | undefined;
    const show = (label: string, dim = sound.enabled) => {
      clearTimeout(dimTimer);
      button.textContent = label;
      button.classList.toggle("on", dim);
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
      if (result !== "ok") return show(ENABLE_ERRORS[result]);
      if (sound.skipped.length === 0) return show("🔊 音あり");
      // 読めない音の知らせは、読める間だけ薄くしない
      show(`🔊 音あり。${skippedMessage(sound.skipped)}`, false);
      dimTimer = setTimeout(() => button.classList.add("on"), 8000);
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
