// 接続確認用の最小画面。参加者・スクリーン・司会の画面は後続のIssueで置き換える。
const eventId = new URLSearchParams(location.search).get("event") ?? "demo";
const status = document.getElementById("status");
document.getElementById("event").textContent = eventId;

const url = new URL(`/api/events/${encodeURIComponent(eventId)}/ws`, location.href);
url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

const socket = new WebSocket(url);
socket.addEventListener("message", (message) => {
  const data = JSON.parse(message.data);
  if (data.type === "hello") {
    status.textContent = `接続しました（この大会の接続数: ${data.connections}）`;
  }
});
socket.addEventListener("close", () => {
  status.textContent = "切断されました";
});
