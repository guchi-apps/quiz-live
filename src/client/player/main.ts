/** 参加者画面。参加登録・復帰と、回答の送信。描画は`view.ts`、表示の判定は`model.ts`。 */
import type {
  JoinResult,
  PlayerState,
  RecoverRequest,
  RegisterRequest,
} from "../../shared/protocol.js";
import { connect, type Connection, type KeyValueStore, type ConnectionStatus } from "../common/connection.js";
import { imageUrl, preloadPictures } from "../common/picture.js";
import { applyTheme, setupColorModeChoices } from "../common/theme.js";
import { identityStore, parseJoinPath, type JoinUrl } from "./identity.js";
import {
  answerView,
  outdated,
  parseGuess,
  picksOf,
  pickView,
  receiptFromState,
  togglePick,
  type Receipt,
} from "./model.js";
import { element, render as renderView, renderTimer, setupSettingsMenu } from "./view.js";

/** 回答の返事がこれだけ来なければ、接続が生きているかを確かめる */
const ANSWER_CHECK_MS = 3500;

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 画面が消えないようにする。使えない端末やhttpでは何もしない */
function keepAwake() {
  let lock: WakeLockSentinel | null = null;
  const request = async () => {
    if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
    try {
      lock = (await navigator.wakeLock?.request("screen")) ?? null;
    } catch {
      // 省電力中など
    }
  };
  document.addEventListener("visibilitychange", () => void request());
  // 操作の直後でないと許可されないブラウザがある
  document.addEventListener("click", () => void request());
  void request();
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
  let receipt: Receipt | null = null;
  let recovering = false;
  let showingCode = false;
  let status: ConnectionStatus = "connecting";
  let missing = false;
  /** 制限時間が終わる時刻（`performance.now()`基準） */
  let limitAt = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  /** 正解を表示してよい時刻（`performance.now()`基準） */
  let revealAt = 0;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  /** 返事を受け取れていない登録の [内容, 送信ID] */
  let lastRequest: [string, string] | null = null;
  let connection: Connection;
  /** 最初に受け取った状態の版。参加者IDを変えて接続を作り直しても持ち続ける */
  let version: string | undefined;
  /** 複数選択・順番選択で選んでいる途中の番号。出題（`round`）ごとに作り直す */
  let draft: { round: number; picks: number[]; edited: boolean } | null = null;
  /** 予想の入力欄を書き換えて、まだ送っていない同点決勝の`round` */
  let guessRound: number | null = null;

  const remainingMs = () => Math.max(0, limitAt - performance.now());
  /** 今出ている問題（通常の問題か同点決勝） */
  const asking = (of: PlayerState | null) => of?.question ?? of?.tiebreak ?? null;

  function render() {
    renderView(
      {
        state,
        recoveryCode: identity?.recoveryCode ?? null,
        teamCode,
        recovering,
        showingCode,
        holdingReveal: performance.now() < revealAt,
        connection: status,
        missing,
        pending: connection?.pendingAnswer ?? null,
        receipt,
        remainingMs: remainingMs(),
        imageUrl: (imageId) => imageUrl(eventId, imageId),
        draft: currentDraft(),
        draftEdited: draft?.round === state?.question?.round && draft?.edited === true,
        guessEdited: guessRound !== null && guessRound === state?.tiebreak?.round,
      },
      { choose, toggle, reset, submit },
    );
  }

  /** 今の出題で選んでいる番号。出題が変わったら、記録された回答（押し直せる大会で選び直すため）から始める */
  function currentDraft(): number[] {
    const question = state?.question;
    if (!question?.pick) return [];
    if (draft?.round !== question.round) {
      const view = answerView(state!, connection?.pendingAnswer ?? null, receipt, remainingMs());
      draft = { round: question.round, picks: picksOf(view.choice), edited: false };
    }
    return draft.picks;
  }

  function toggle(choice: number) {
    const rule = state?.question?.pick;
    if (!rule || remainingMs() === 0) return;
    draft = { round: state!.question!.round, picks: togglePick(rule, currentDraft(), choice), edited: true };
    render();
  }

  function reset() {
    if (!state?.question?.pick) return;
    draft = { round: state.question.round, picks: [], edited: true };
    render();
  }

  function submit() {
    const question = state?.question;
    if (!question?.pick || remainingMs() === 0) return;
    const { complete, code } = pickView(question.pick, currentDraft(), question.choices.length);
    if (!complete) return;
    draft!.edited = false;
    choose(code);
  }

  /** 出題中だけ残り時間を進め、0になったらボタンを押せなくする。 */
  function tick() {
    clearInterval(ticker);
    if (state?.phase !== "question" || !asking(state) || remainingMs() === 0) return;
    ticker = setInterval(() => {
      if (remainingMs() > 0) {
        // 同点決勝の対象外の人には、残り時間を出していない
        renderTimer(asking(state)!, remainingMs());
      } else {
        clearInterval(ticker);
        render();
      }
    }, 200);
  }

  /** 切れたことに気付かないまま送り続けると、締め切りに間に合わないことがある */
  function watch(answerId: string) {
    setTimeout(() => {
      if (status === "open" && connection.pendingAnswer?.answerId === answerId) connection.wake();
    }, ANSWER_CHECK_MS);
    render();
  }

  function choose(choice: number) {
    if (!state?.question || remainingMs() === 0) return;
    watch(connection.answer(state.question.round, choice).answerId);
  }

  function onState(next: PlayerState) {
    // 参加者IDと返事待ちの回答は端末に保存してあるので、読み込み直しても続けられる
    if (outdated(version, next)) {
      location.reload();
      return;
    }
    version ??= next.version;
    applyTheme(next.theme, storage);

    // 次の問題が出たら、復帰コードの表示は閉じる
    const round = next.phase === "question" ? asking(next)?.round : undefined;
    if (state && round !== undefined && round !== asking(state)?.round) showingCode = false;
    // 回答時間の上りの遅れは往復時間で見積もるので、問題が届いたらその時点の回線で測り直す
    if (next.phase === "question" && next.question && next.question.round !== state?.question?.round) {
      connection.measure();
    }

    // 選択肢を出す前に画像を読み込んでおき、開始した瞬間に出せるようにする
    if (next.standby?.images && next.me) {
      preloadPictures(next.standby.images.flatMap((id) => (id ? [imageUrl(eventId, id)] : [])));
    }

    state = next;
    receipt = receiptFromState(next, receipt);
    limitAt = performance.now() + (asking(next)?.remainingMs ?? 0);
    // スクリーンが正解を強調するまで、締め切りの画面のまま待つ
    // `null`は司会の操作待ち。押されると状態が届き直す
    const holdMs = next.reveal
      ? next.reveal.highlightInMs
      : next.tiebreak?.result
        ? next.tiebreak.result.highlightInMs
        : 0;
    revealAt = holdMs === null ? Infinity : performance.now() + holdMs;
    clearTimeout(revealTimer);
    if (holdMs !== null && holdMs > 0) revealTimer = setTimeout(render, holdMs);

    // 大会がリセットされて参加者IDが無効になったら、登録画面に戻す。
    // 別のタブで登録し直していれば、その参加者に切り替える
    if (identity && next.configured && !next.me) {
      identity = store.discard(identity.participantId);
      showingCode = false;
      receipt = null;
      if (identity) {
        state = null;
        clearInterval(ticker);
        connection.close();
        open();
      }
    }
    render();
    tick();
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
      onStatus: (next) => {
        status = next;
        // 接続を作っている最中（`connect`の中）から呼ばれる最初の通知では描かない
        if (next !== "connecting") render();
      },
      onState: (next) => onState(next as PlayerState),
      onNotFound: () => {
        missing = true;
        status = "reconnecting";
        clearInterval(ticker);
        render();
      },
      onAnswer: (result) => {
        if (result.status !== "unknown") receipt = result;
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
      // 出題中なら残り時間の更新が動いている。新しい状態が届くまで止める
      clearInterval(ticker);
      receipt = null;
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
  function requestId(nickname: string, team: string | null): string {
    const content = JSON.stringify([nickname.trim(), team]);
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
    const data = new FormData(form);
    const nickname = String(data.get("nickname"));
    // 共通のQRコードで開いたときは、選んだチーム
    const team = teamCode ?? (data.get("team") as string | null);
    void join(form, "participants", { requestId: requestId(nickname, team), nickname, teamCode: team });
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

  element<HTMLFormElement>("guess-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state?.tiebreak || remainingMs() === 0) return;
    const input = element<HTMLInputElement>("guess");
    const value = parseGuess(input.value);
    element("guess-error").textContent = value === null ? "数値を入力してください" : "";
    if (value === null) return;
    input.blur();
    guessRound = null;
    watch(connection.guess(state.tiebreak.round, value).answerId);
  });

  element("guess").addEventListener("input", () => {
    guessRound = state?.tiebreak?.round ?? null;
    render();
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
  addEventListener("offline", () => connection.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") connection.wake();
  });

  keepAwake();
  open();
  render();
}

setupColorModeChoices(element("color-mode"), localStore());
setupSettingsMenu();

const url = parseJoinPath(location.pathname);
if (url) start(url);
else element("message").textContent = "参加用のURLが正しくありません。QRコードを読み取り直してください。";
