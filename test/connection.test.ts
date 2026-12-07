import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connect,
  type Connection,
  type ConnectionOptions,
  type SocketLike,
} from "../src/client/common/connection";
import type { AnswerResult, EventState } from "../src/shared/protocol";
import { countRows, request, run, setup, state } from "./helpers";

/** 本物のWorkerにつなぐ、切ったり戻したりできる回線。 */
function network() {
  const net = {
    /** WebSocketが使えるか */
    socket: true,
    /** HTTPが使えるか */
    http: true,
    /** サーバーからの返信を捨てる（接続は切れたように見えない） */
    mute: false,
    opened: 0,
    cut() {
      net.socket = false;
      net.http = false;
      for (const disconnect of disconnects) disconnect();
    },
    restore() {
      net.socket = true;
      net.http = true;
    },
  };
  const disconnects = new Set<() => void>();

  const createSocket = (url: string): SocketLike => {
    const listeners: Record<string, ((event: { data?: unknown; code?: number }) => void)[]> = {};
    const emit = (type: string, event: { data?: unknown; code?: number } = {}) =>
      listeners[type]?.forEach((listener) => listener(event));
    let real: WebSocket | undefined;

    void (async () => {
      const { pathname, search } = new URL(url);
      const response = net.socket
        ? await request(pathname + search, { headers: { Upgrade: "websocket" } })
        : undefined;
      if (!response?.webSocket) return emit("close", { code: 1006 });
      real = response.webSocket;
      real.addEventListener("message", ({ data }) => {
        if (!net.mute) emit("message", { data });
      });
      real.accept();
      net.opened += 1;
      disconnects.add(() => {
        real?.close(1000);
        emit("close", { code: 1006 });
      });
      emit("open");
    })();

    return {
      send: (data) => {
        if (net.socket) real?.send(data);
      },
      close: () => real?.close(1000),
      addEventListener: (type, listener) => void (listeners[type] ??= []).push(listener),
    };
  };

  const fetch: ConnectionOptions["fetch"] = async (url, init) => {
    if (!net.http) throw new TypeError("offline");
    const { pathname, search } = new URL(url);
    return request(pathname + search, init);
  };

  return { net, createSocket, fetch };
}

const connections: Connection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
});

async function player(eventId: string) {
  const participantId = await setup(eventId);
  const { net, createSocket, fetch } = network();
  const states: EventState[] = [];
  const results: AnswerResult[] = [];
  const statuses: string[] = [];
  const saved = new Map<string, string>();
  const connection = connect({
    eventId,
    role: "player",
    baseUrl: "https://example.com",
    participantId: () => participantId,
    onState: (item) => states.push(item),
    onAnswer: (item) => results.push(item),
    onStatus: (item) => statuses.push(item),
    createSocket,
    fetch,
    storage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => void saved.set(key, value),
      removeItem: (key) => void saved.delete(key),
    },
    timing: {
      backoffMinMs: 20,
      backoffMaxMs: 50,
      pollMs: 60,
      pingMs: 50,
      silenceMs: 400,
      retryMs: 100,
    },
  });
  connections.push(connection);
  await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));

  const open = async () => {
    await run(eventId, { type: "open" });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe("question"));
    return states.at(-1)!.question!.round;
  };

  return { net, connection, participantId, states, results, statuses, saved, open };
}

describe("画面の接続", () => {
  it("切断中に押した回答が、再接続後に1回だけ記録される", async () => {
    const { net, connection, results, saved, open } = await player("client-offline");
    const round = await open();

    net.cut();
    connection.answer(round, 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(connection.pendingAnswer).toMatchObject({ round, choice: 2 });
    expect(saved.size).toBe(1);
    expect(await countRows("client-offline", "answers")).toBe(0);

    net.restore();
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toMatchObject({ status: "accepted", choice: 2 });
    expect(connection.pendingAnswer).toBeNull();
    expect(saved.size).toBe(0);
    expect(await countRows("client-offline", "answers")).toBe(1);
    expect(await countRows("client-offline", "answer_ids")).toBe(1);
  });

  it("返事だけが届かなくても、送り直しは1回分", async () => {
    const { net, connection, results, open } = await player("client-lost");
    const round = await open();

    net.mute = true;
    connection.answer(round, 1);
    await vi.waitFor(async () => expect(await countRows("client-lost", "answers")).toBe(1));
    expect(results).toHaveLength(0);

    net.mute = false;
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toMatchObject({ status: "accepted", choice: 1 });
    expect(await countRows("client-lost", "answer_ids")).toBe(1);
  });

  it("WebSocketが使えないあいだは、HTTPで状態を確認して回答を送る", async () => {
    const { net, connection, states, results, open } = await player("client-http");
    const round = await open();

    net.cut();
    net.http = true;
    connection.answer(round, 3);
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toMatchObject({ status: "accepted", choice: 3 });

    await run("client-http", { type: "close" });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe("closed"));
    expect((await state("client-http", "screen")).phase).toBe("closed");
  });

  it("何も届かなくなったら、接続を張り直す", async () => {
    const { net, statuses } = await player("client-silent");

    net.mute = true;
    await vi.waitFor(() => expect(statuses).toContain("reconnecting"), { timeout: 2000 });
    net.mute = false;
    await vi.waitFor(() => expect(statuses.at(-1)).toBe("open"), { timeout: 2000 });
    expect(net.opened).toBeGreaterThan(1);
  });
});
