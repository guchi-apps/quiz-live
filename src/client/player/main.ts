/** 参加者画面のうち、参加登録・復帰・復帰コードの表示。回答の画面は#5で足す。 */
import type {
  JoinResult,
  PlayerState,
  RecoverRequest,
  RegisterRequest,
} from "../../shared/protocol.js";
import { connect, type Connection, type KeyValueStore } from "../common/connection.js";
import { identityStore, parseJoinPath, type JoinUrl } from "./identity.js";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function start({ eventId, teamCode }: JoinUrl) {
  const storage = localStore();
  const store = identityStore(
    eventId,
    {
      read: () => document.cookie,
      write: (cookie) => {
        document.cookie = cookie;
      },
    },
    storage,
  );
  const requestKey = `quiz-live:${eventId}:register-request`;

  let identity = store.load();
  let state: PlayerState | null = null;
  let recovering = false;
  let showingCode = false;
  /** 返事を受け取れていない登録の [内容, 送信ID] */
  let lastRequest: [string, string] | null = null;
  let connection: Connection;

  function render() {
    const me = identity ? (state?.me ?? null) : null;
    const joined = me !== null;
    const needsTeamQr = state?.mode === "team" && teamCode === null;
    const form = !state || !state.configured || identity ? null : recovering ? "recover" : "register";

    element("title").textContent = state?.configured ? state.title : "クイズに参加";
    element("register-view").hidden = form !== "register" || needsTeamQr;
    element("recover-view").hidden = form !== "recover";
    element("code-view").hidden = !showingCode;
    element("joined-view").hidden = !joined || showingCode;

    const message =
      !state || (identity && !joined)
        ? "接続中…"
        : !state.configured
          ? "準備中です。始まるまで、このままお待ちください。"
          : form === "register" && needsTeamQr
            ? "チームのQRコードを読み取ってください"
            : "";
    element("message").textContent = showingCode ? "" : message;

    const toggle = element("switch");
    toggle.hidden = form === null;
    toggle.textContent = recovering ? "はじめて参加する" : "復帰コードで続きから参加する";

    const badge = element("badge");
    badge.hidden = !identity || showingCode;
    badge.textContent = `復帰コード ${identity?.recoveryCode ?? ""}`;
    element("code").textContent = identity?.recoveryCode ?? "";

    if (!me || !state) return;
    element("nickname").textContent = me.nickname;
    element("count").textContent = String(state.participantCount);
    const team = element("team");
    team.hidden = !me.team;
    team.textContent = me.team?.name ?? "";
    team.style.borderColor = me.team?.color ?? "";
  }

  /**
   * 参加者IDを決めて接続する。IDが変わるときは接続ごと作り直す
   * （同じ接続のままだと、前のIDに向けた「未登録」の配信が後から届き、新しいIDを消してしまう）
   */
  function open() {
    connection = connect({
      eventId,
      role: "player",
      baseUrl: location.origin,
      participantId: () => identity?.participantId ?? null,
      onStatus: (status) => {
        element("status").textContent = status === "reconnecting" ? "再接続中…" : "";
      },
      onState: (next) => {
        state = next as PlayerState;
        // 大会がリセットされて参加者IDが無効になったら、登録画面に戻す。
        // 別のタブで登録し直していれば、その参加者に切り替える
        if (identity && state.configured && !state.me) {
          identity = store.discard(identity.participantId);
          showingCode = false;
          if (identity) {
            state = null;
            connection.close();
            open();
          }
        }
        render();
      },
    });
  }

  /** 登録・復帰を送る。成功したら保存して接続し直す。 */
  async function join(
    form: HTMLFormElement,
    action: "participants" | "recover",
    body: RegisterRequest | RecoverRequest,
  ) {
    const button = form.querySelector("button")!;
    const error = element("error");
    button.disabled = true;
    error.textContent = "";
    // AbortSignal.timeout は Safari 16 未満（iOS 15 など）に無い
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 15_000);
    try {
      const response = await fetch(`/api/events/${eventId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      const result = (await response.json()) as JoinResult;
      if (!result.ok) {
        error.textContent = result.error;
        return;
      }
      identity = { participantId: result.participantId, recoveryCode: result.recoveryCode };
      store.save(identity);
      lastRequest = null;
      storage?.removeItem(requestKey);
      showingCode = action === "participants";
      state = null;
      form.reset();
      connection.close();
      open();
      render();
    } catch {
      error.textContent = "通信できませんでした。電波のよい場所で、もう一度押してください";
    } finally {
      clearTimeout(timeout);
      button.disabled = false;
    }
  }

  /** 同じ内容の送り直し（再読み込みの後を含む）には同じIDを使い、参加者が増えないようにする。 */
  function requestId(nickname: string): string {
    const content = JSON.stringify([nickname.trim(), teamCode]);
    let request = lastRequest;
    try {
      request ??= JSON.parse(storage?.getItem(requestKey) ?? "null") as [string, string] | null;
    } catch {
      // 壊れていれば作り直す
    }
    if (request?.[0] !== content) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      request = [content, Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")];
    }
    lastRequest = request;
    try {
      storage?.setItem(requestKey, JSON.stringify(request));
    } catch {
      // 保存できなくても、このページを開いている間は同じIDを使える
    }
    return request[1];
  }

  element<HTMLFormElement>("register-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const nickname = String(new FormData(form).get("nickname"));
    void join(form, "participants", { requestId: requestId(nickname), nickname, teamCode });
  });

  element<HTMLFormElement>("recover-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    void join(form, "recover", {
      nickname: String(data.get("nickname")),
      code: String(data.get("code")),
    });
  });

  element("switch").addEventListener("click", () => {
    recovering = !recovering;
    element("error").textContent = "";
    render();
  });
  element("badge").addEventListener("click", () => {
    showingCode = true;
    render();
  });
  element("code-ok").addEventListener("click", () => {
    showingCode = false;
    render();
  });

  addEventListener("online", () => connection.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") connection.wake();
  });

  open();
  render();
}

const url = parseJoinPath(location.pathname);
if (url) start(url);
else element("message").textContent = "参加用のURLが正しくありません。QRコードを読み取り直してください。";
