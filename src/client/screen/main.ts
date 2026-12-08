/**
 * スクリーン画面（プロジェクター用）の入り口。`/screen/?event=<大会ID>`
 * `preview=1`は司会画面の小窓で、接続中のスクリーンの数に含めない。
 */
import type { ScreenState } from "../../shared/protocol.js";
import { connect } from "../common/connection.js";
import { parseEventId } from "./logic.js";
import { createScreen } from "./view.js";

const viewport = document.getElementById("viewport")!;
const eventId = parseEventId(location.search);

if (eventId === null) {
  viewport.textContent = "大会IDが正しくありません。URLを確かめてください。";
} else {
  const screen = createScreen(viewport, { eventId, origin: location.origin });
  const connection = connect({
    eventId,
    role: "screen",
    preview: new URLSearchParams(location.search).get("preview") === "1",
    baseUrl: location.origin,
    // 同じブラウザで参加者として返事待ちになった回答を、読み込んで送らないようにする
    storage: null,
    onState: (state) => screen.render(state as ScreenState),
    onStatus: (status) => screen.setReconnecting(status === "reconnecting"),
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
