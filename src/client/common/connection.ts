/**
 * 3画面で共通の接続。弱い回線を前提に、次を引き受ける。
 *
 * - 状態の受信と、指数バックオフでの自動再接続
 * - 切断中だけ、10秒ごとにHTTPで状態を確認する
 * - 生存確認: しばらく何も届かなければ接続を張り直す
 * - 回答は返事が届くまで送り直す（端末に保存し、再読み込みしても残る）
 * - 回答時間の計測: 押した時刻を回答と一緒に保存し、送るたびに「押してから送るまで」と、
 *   生存確認（`ping`→`pong`）で測った往復時間を添える（`AnswerTiming`）
 *
 * テストから差し替えられるように、ソケット・fetch・保存先は引数で受ける。
 */
import {
  CLIENT_GENERATION,
  CLOSE_NOT_FOUND,
  CLOSE_UNAUTHORIZED,
  type AnswerInput,
  type AnswerResult,
  type AnswerTiming,
  type ClientMessage,
  type EventState,
  type Role,
  type ServerMessage,
} from "../../shared/protocol.js";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  addEventListener(
    type: "open" | "message" | "close",
    listener: (event: { data?: unknown; code?: number }) => void,
  ): void;
}

export interface HttpRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface Timing {
  backoffMinMs: number;
  backoffMaxMs: number;
  /** 切断中の状態確認の間隔 */
  pollMs: number;
  pingMs: number;
  /** これだけ何も届かなければ張り直す */
  silenceMs: number;
  /** 返事の無い回答を送り直す間隔 */
  retryMs: number;
}

// 間隔を短くすると無料枠（1日10万リクエスト）に響く。この値で200人×1時間×20問は
// 約1万2千リクエストの見込み（内訳は docs/spec.md の「1日の使用量の見込み」）
const DEFAULT_TIMING: Timing = {
  backoffMinMs: 1000,
  backoffMaxMs: 15000,
  pollMs: 10000,
  pingMs: 20000,
  silenceMs: 45000,
  retryMs: 3000,
};

export interface ConnectionOptions {
  eventId: string;
  role: Role;
  /** スクリーンのみ。司会画面の小窓として接続する（接続中のスクリーンに数えない） */
  preview?: boolean;
  /** `location.origin` */
  baseUrl: string;
  onState: (state: EventState) => void;
  onStatus?: (status: ConnectionStatus) => void;
  /** 送った回答の返事（送り直しの末に届いたものを含む） */
  onAnswer?: (result: AnswerResult) => void;
  /** 管理者キーが違う。以後は接続し直さない */
  onUnauthorized?: () => void;
  /** 大会が作成されていない。以後は接続し直さない */
  onNotFound?: () => void;
  /** 参加者のみ。未登録なら`null` */
  participantId?: () => string | null;
  /** 司会のみ */
  adminKey?: () => string | null;
  createSocket?: (url: string) => SocketLike;
  fetch?: (url: string, init: HttpRequest) => Promise<HttpResponse>;
  /** 返事待ちの回答の保存先。既定は`localStorage`（使えなければメモリのみ） */
  storage?: KeyValueStore | null;
  timing?: Partial<Timing>;
  /** 経過時間を測る時計（ミリ秒）。既定は`performance`（時刻合わせの影響を受けない） */
  now?: () => number;
}

export interface Connection {
  /** 返事を待っている回答。画面の「送信待ち…」に使う */
  readonly pendingAnswer: AnswerInput | null;
  /** 回答を送る。返事が来るまで送り直し、前の返事待ちは置き換える */
  answer(round: number, choice: number): AnswerInput;
  /** 同点決勝の予想値を送る。送り直しは`answer`と同じ */
  guess(round: number, value: number): AnswerInput;
  /**
   * 状態を取り直す。参加者IDを変えるときには使わず、`close()`して作り直す
   * （前のIDに向けた配信が後から届く）
   */
  refresh(): void;
  /** 画面の復帰や回線の復帰で呼ぶと、待たずに接続し直す・生存を確かめる */
  wake(): void;
  /**
   * 往復時間を測り直す（`ping`を1回送る）。回答時間の見積もりを、その時点の回線に合わせるために
   * 問題が届いたときに呼ぶ。つながっていなければ何もしない
   */
  measure(): void;
  /**
   * スクリーン（小窓を除く）と司会のみ。効果音のオン・オフをサーバーへ伝える（司会用画面の表示に使う）。
   * つなぎ直すたびに、最初の状態を受け取ってから送り直す（認証の前に送ると捨てられるため）
   */
  setSound(on: boolean): void;
  close(): void;
}

type Timer = ReturnType<typeof setTimeout>;

/** 返事待ちの回答。`pressedAt`は押した時刻（`now()`の値。送らない） */
type Pending = AnswerInput & { pressedAt?: number };

/**
 * 再読み込みをまたいでも差が使えるように、ページを開いた時刻に経過時間を足す。
 * `Date.now()`と違い、ページを開いている間は端末の時刻合わせで飛ばない
 */
function defaultNow(): number {
  return performance.timeOrigin + performance.now();
}

/** `crypto.randomUUID`はhttpのLANアドレスでは使えないため、乱数から作る */
function newAnswerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function defaultStorage(): KeyValueStore | null {
  try {
    return (globalThis as { localStorage?: KeyValueStore }).localStorage ?? null;
  } catch {
    return null;
  }
}

export function connect(options: ConnectionOptions): Connection {
  const { eventId, role, baseUrl, onState, onStatus, onAnswer } = options;
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const createSocket =
    options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
  const request =
    options.fetch ?? ((url: string, init: HttpRequest): Promise<HttpResponse> => fetch(url, init));
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = options.now ?? defaultNow;
  const storageKey = `quiz-live:${eventId}:pending-answer`;
  const apiUrl = `${baseUrl}/api/events/${encodeURIComponent(eventId)}`;

  let socket: SocketLike | null = null;
  let open = false;
  let closed = false;
  let attempts = 0;
  let lastReceivedAt = 0;
  let pending: Pending | null = load();
  /** 返事を待っている`ping`を送った時刻。`pong`は順に返るので、1つだけ待つ */
  let pingSentAt: number | null = null;
  /** 直近に測った往復時間 */
  let rttMs: number | undefined;
  let reconnectTimer: Timer | undefined;
  let pollTimer: Timer | undefined;
  let pingTimer: Timer | undefined;
  let retryTimer: Timer | undefined;
  /** 効果音を鳴らしているか */
  let soundOn = false;
  /** 今のソケットで最初の状態を受け取った（`sound`を送ってよい） */
  let received = false;

  function load(): Pending | null {
    try {
      return JSON.parse(storage?.getItem(storageKey) ?? "null") as Pending | null;
    } catch {
      return null;
    }
  }

  function setPending(answer: Pending | null) {
    pending = answer;
    try {
      if (answer) storage?.setItem(storageKey, JSON.stringify(answer));
      else storage?.removeItem(storageKey);
    } catch {
      // 保存できなくても、このページを開いている間は送り直せる
    }
  }

  function settle(result: AnswerResult) {
    if (pending?.answerId !== result.answerId) return;
    setPending(null);
    clearTimeout(retryTimer);
    onAnswer?.(result);
  }

  function send(message: ClientMessage) {
    try {
      socket?.send(JSON.stringify(message));
    } catch {
      // 送り直しか再接続で回復する
    }
  }

  function sendGreeting() {
    if (role === "player") {
      send({ type: "hello", participantId: options.participantId?.() ?? null, client: CLIENT_GENERATION });
    } else if (role === "admin") {
      send({ type: "auth", key: options.adminKey?.() ?? "" });
    }
  }

  /** 送る形。押した時刻の代わりに、押してからの時間と往復時間を添える */
  function outgoing(answer: Pending): AnswerInput & AnswerTiming {
    const { pressedAt, ...rest } = answer;
    if (pressedAt === undefined || rest.choice === undefined) return rest;
    return {
      ...rest,
      heldMs: Math.max(0, Math.round(now() - pressedAt)),
      ...(rttMs === undefined ? {} : { rttMs: Math.round(rttMs) }),
    };
  }

  /** 返事待ちの回答を、使える経路で送る。返事が来るまで繰り返す。 */
  function flush() {
    clearTimeout(retryTimer);
    if (closed || !pending) return;
    if (open) {
      send({ type: "answer", ...outgoing(pending) });
      retryTimer = setTimeout(flush, timing.retryMs);
    } else {
      // 切断中はHTTPで送る。次の機会は状態確認と同じ間隔
      void postAnswer(pending);
      retryTimer = setTimeout(flush, timing.pollMs);
    }
  }

  async function postAnswer(answer: Pending) {
    try {
      const response = await request(`${apiUrl}/answers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participantId: options.participantId?.() ?? null, ...outgoing(answer) }),
      });
      if (closed) return;
      if (response.ok) settle((await response.json()) as AnswerResult);
      // 形が不正な回答は、何度送っても通らない
      else if (response.status === 400 && pending?.answerId === answer.answerId) setPending(null);
    } catch {
      // 圏外。次の機会に送り直す
    }
  }

  async function poll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, timing.pollMs);
    try {
      const headers: Record<string, string> = {};
      const participantId = options.participantId?.();
      if (participantId) headers["X-Participant-Id"] = participantId;
      if (role === "admin") headers.Authorization = `Bearer ${options.adminKey?.() ?? ""}`;

      const response = await request(`${apiUrl}/state?role=${role}`, { headers });
      // 待つ間につながり直していれば、古い状態で上書きしない
      if (closed || open) return;
      if (response.status === 404) {
        stop();
        options.onNotFound?.();
        return;
      }
      if (response.ok) onState((await response.json()) as EventState);
    } catch {
      // 圏外
    }
  }

  function ping() {
    clearTimeout(pingTimer);
    if (!open) return;
    if (Date.now() - lastReceivedAt >= timing.silenceMs) {
      drop();
      return;
    }
    sendPing();
    pingTimer = setTimeout(ping, Math.min(timing.pingMs, timing.silenceMs));
  }

  /** `ping`を送り、`pong`までの往復時間を測る。前の`ping`の返事を待っている間は測り直さない */
  function sendPing() {
    const at = now();
    // 返事が無いまま長く経った`ping`は失われたとみなす
    if (pingSentAt !== null && at - pingSentAt < timing.silenceMs) {
      try {
        socket?.send("ping");
      } catch {
        // 無応答の時間切れで張り直す
      }
      return;
    }
    pingSentAt = at;
    try {
      socket?.send("ping");
    } catch {
      pingSentAt = null;
    }
  }

  /** 今の接続を捨てて、間を置いてつなぎ直す。 */
  function drop() {
    const old = socket;
    // 先に手放すことで、古いソケットから後で届くイベントを無視する
    socket = null;
    open = false;
    pingSentAt = null;
    clearTimeout(reconnectTimer);
    clearTimeout(pingTimer);
    try {
      old?.close(1000);
    } catch {
      // すでに閉じている
    }
    if (closed) return;

    onStatus?.("reconnecting");
    // 全員が同時に戻らないように、待ち時間をばらつかせる
    const delay = Math.min(timing.backoffMaxMs, timing.backoffMinMs * 2 ** attempts);
    attempts += 1;
    reconnectTimer = setTimeout(openSocket, delay * (0.5 + Math.random() / 2));
    if (pollTimer === undefined) pollTimer = setTimeout(poll, timing.pollMs);
    flush();
  }

  function openSocket() {
    clearTimeout(reconnectTimer);
    const url = `${apiUrl.replace(/^http/, "ws")}/ws?role=${role}${options.preview ? "&preview=1" : ""}`;
    let created: SocketLike;
    try {
      created = createSocket(url);
    } catch {
      drop();
      return;
    }
    socket = created;
    received = false;
    // つながらないまま固まる場合の時間切れ
    reconnectTimer = setTimeout(drop, timing.silenceMs);

    created.addEventListener("open", () => {
      if (socket !== created) return;
      clearTimeout(reconnectTimer);
      open = true;
      lastReceivedAt = Date.now();
      clearTimeout(pollTimer);
      pollTimer = undefined;
      onStatus?.("open");
      sendGreeting();
      flush();
      pingTimer = setTimeout(ping, Math.min(timing.pingMs, timing.silenceMs));
    });

    created.addEventListener("message", ({ data }) => {
      if (socket !== created) return;
      lastReceivedAt = Date.now();
      if (data === "pong") {
        if (pingSentAt !== null) rttMs = now() - pingSentAt;
        pingSentAt = null;
        return;
      }
      if (typeof data !== "string") return;
      const message = JSON.parse(data) as ServerMessage;
      if (message.type === "state") {
        // 受け取れたら回線は使えるので、再接続の間隔を戻す
        attempts = 0;
        // 新しいソケットのサーバー側は「音なし」から始まる
        if (!received && soundOn) send({ type: "sound", on: true });
        received = true;
        onState(message.state);
      } else if (message.type === "answerResult") {
        settle(message.result);
      }
    });

    created.addEventListener("close", ({ code }) => {
      if (socket !== created) return;
      if (code === CLOSE_UNAUTHORIZED) {
        stop();
        options.onUnauthorized?.();
        return;
      }
      if (code === CLOSE_NOT_FOUND) {
        stop();
        options.onNotFound?.();
        return;
      }
      drop();
    });
  }

  function stop() {
    closed = true;
    open = false;
    for (const timer of [reconnectTimer, pollTimer, pingTimer, retryTimer]) clearTimeout(timer);
    const old = socket;
    socket = null;
    try {
      old?.close(1000);
    } catch {
      // すでに閉じている
    }
  }

  function submit(content: { round: number } & ({ choice: number } | { value: number })) {
    const answer: Pending = { answerId: newAnswerId(), ...content, pressedAt: now() };
    setPending(answer);
    flush();
    return answer;
  }

  onStatus?.("connecting");
  openSocket();

  return {
    get pendingAnswer() {
      return pending;
    },
    answer(round, choice) {
      return submit({ round, choice });
    },
    guess(round, value) {
      return submit({ round, value });
    },
    refresh() {
      if (open) sendGreeting();
      else void poll();
    },
    wake() {
      if (closed) return;
      if (!open) {
        attempts = 0;
        drop();
      } else {
        // 画面を消していた間に切れているかもしれないので、状態を取り直して確かめる
        const before = lastReceivedAt;
        if (role === "screen") sendPing();
        else sendGreeting();
        const checked = socket;
        setTimeout(() => {
          if (socket === checked && lastReceivedAt === before) drop();
        }, timing.retryMs);
      }
    },
    measure() {
      if (open && !closed) sendPing();
    },
    setSound(on) {
      if (soundOn === on) return;
      soundOn = on;
      if (open && received) send({ type: "sound", on });
    },
    close: stop,
  };
}
