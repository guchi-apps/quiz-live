// 接続確認用の最小画面。参加者・スクリーン・司会の画面は後続のIssueで置き換える。
import { connect } from "/build/client/common/connection.js";

const PHASES = {
  idle: "待機中",
  question: "出題中",
  closed: "締め切り",
  reveal: "正解発表",
  ranking: "ランキング",
};
const STATUSES = { connecting: "接続中…", open: "接続しました", reconnecting: "再接続中…" };

const eventId = new URLSearchParams(location.search).get("event");
const element = (id) => document.getElementById(id);
if (eventId) {
  element("event").textContent = eventId;
  connect({
    eventId,
    role: "screen",
    baseUrl: location.origin,
    onStatus: (status) => {
      element("status").textContent = STATUSES[status];
    },
    onNotFound: () => {
      element("status").textContent = "大会がありません";
    },
    onState: (state) => {
      element("title").textContent = state.configured ? state.title : "（設定がありません）";
      element("phase").textContent = PHASES[state.phase];
      element("participants").textContent = String(state.participantCount);
      element("question").textContent = state.question
        ? `第${state.question.number}問 ${state.question.text}`
        : "";
    },
  });
} else {
  element("status").textContent = "URLに ?event=<大会ID> を付けて開いてください";
}
