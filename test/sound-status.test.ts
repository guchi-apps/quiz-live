import { afterEach, describe, expect, it, vi } from "vitest";
import { soundStatus } from "../src/client/admin/sound-status-model";
import { connect, type Connection, type SocketLike } from "../src/client/common/connection";
import type { AdminState, EventState } from "../src/shared/protocol";
import { ADMIN_KEY, request, setup, socket, state } from "./helpers";

describe("効果音のチップの表示（#284）", () => {
  it("どこも鳴らしていなければ灰色の「音」", () => {
    expect(soundStatus(false, { screen: 0, admin: 0 })).toMatchObject({ on: false, label: "🔇 音", overlap: false });
    expect(soundStatus(false, null)).toMatchObject({ on: false, label: "🔇 音" });
  });

  it("鳴らしている場所を並べ、2台以上なら重なると出す", () => {
    expect(soundStatus(true, { screen: 0, admin: 0 })).toMatchObject({
      on: true,
      label: "🔊 この端末で音あり",
      overlap: false,
    });
    expect(soundStatus(false, { screen: 1, admin: 0 })).toMatchObject({
      label: "🔊 スクリーンで音あり",
      overlap: false,
    });
    const both = soundStatus(true, { screen: 2, admin: 1 });
    expect(both.label).toBe("🔊 この端末・スクリーン2台・ほかの司会用画面で音あり");
    expect(both.overlap).toBe(true);
    expect(both.rows.map((row) => row.value)).toEqual(["音あり", "2台", "1台"]);
  });
});

describe("効果音を鳴らしている画面の数（#284）", () => {
  it("スクリーン・司会のオン・オフを司会へ配り、受け取る端末自身は数えない", async () => {
    await setup("sound-count");
    const screen = await socket("sound-count", "screen");
    await screen.nextState();
    const preview = await socket("sound-count", "screen", "&preview=1");
    await preview.nextState();
    const admin = await socket("sound-count", "admin");
    admin.send({ type: "auth", key: ADMIN_KEY });
    await admin.nextState();
    const other = await socket("sound-count", "admin");
    other.send({ type: "auth", key: ADMIN_KEY });
    await other.nextState();

    screen.send({ type: "sound", on: true });
    // 小窓からの`sound`は数えない
    preview.send({ type: "sound", on: true });
    await admin.nextState<AdminState>((s) => s.soundOn.screen === 1);

    admin.send({ type: "sound", on: true });
    // 自分の分は引かれ、もう1台の司会には数えられる
    const own = await admin.nextState<AdminState>((s) => s.soundOn.screen === 1);
    expect(own.soundOn).toEqual({ screen: 1, admin: 0 });
    await other.nextState<AdminState>((s) => s.soundOn.admin === 1);
    // HTTPで取り直した状態は全数
    expect((await state<AdminState>("sound-count", "admin")).soundOn).toEqual({ screen: 1, admin: 1 });

    screen.send({ type: "sound", on: false });
    await other.nextState<AdminState>((s) => s.soundOn.screen === 0 && s.soundOn.admin === 1);
    // 切れたら数えない
    admin.close();
    await other.nextState<AdminState>((s) => s.soundOn.admin === 0);
    for (const connection of [screen, preview, other]) connection.close();
  });

  it("参加者の`sound`は受け付けない", async () => {
    const participantId = await setup("sound-player");
    const player = await socket("sound-player", "player");
    player.send({ type: "hello", participantId, client: 1 });
    await player.nextState();
    player.send({ type: "sound", on: true });
    expect(JSON.parse(await player.next())).toEqual({ type: "error", code: "bad_message" });
    expect((await state<AdminState>("sound-player", "admin")).soundOn).toEqual({ screen: 0, admin: 0 });
    player.close();
  });
});

describe("接続からの効果音の状態（#284）", () => {
  const opened: Connection[] = [];
  afterEach(() => {
    for (const connection of opened.splice(0)) connection.close();
  });

  /** 本物のWorkerにつなぐソケット。`drop`で今のソケットを切る */
  function sockets() {
    const drops: (() => void)[] = [];
    const createSocket = (url: string): SocketLike => {
      const listeners: Record<string, ((event: { data?: unknown; code?: number }) => void)[]> = {};
      const emit = (type: string, event: { data?: unknown; code?: number } = {}) =>
        listeners[type]?.forEach((listener) => listener(event));
      let real: WebSocket | undefined;
      void (async () => {
        const { pathname, search } = new URL(url);
        const response = await request(pathname + search, { headers: { Upgrade: "websocket" } });
        real = response.webSocket!;
        real.addEventListener("message", ({ data }) => emit("message", { data }));
        real.accept();
        drops.push(() => {
          real?.close(1000);
          emit("close", { code: 1006 });
        });
        emit("open");
      })();
      return {
        send: (data) => real?.send(data),
        close: () => real?.close(1000),
        addEventListener: (type, listener) => void (listeners[type] ??= []).push(listener),
      };
    };
    return { createSocket, drop: () => drops.at(-1)?.(), opens: () => drops.length };
  }

  it("つなぎ直したら、スクリーンの「音あり」を送り直す", async () => {
    await setup("sound-reconnect");
    const { createSocket, drop, opens } = sockets();
    const states: EventState[] = [];
    const screen = connect({
      eventId: "sound-reconnect",
      role: "screen",
      baseUrl: "https://example.com",
      storage: null,
      createSocket,
      onState: (item) => states.push(item),
      timing: { backoffMinMs: 20, backoffMaxMs: 50, pollMs: 60, pingMs: 50, silenceMs: 400, retryMs: 100 },
    });
    opened.push(screen);
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));

    screen.setSound(true);
    await vi.waitFor(async () =>
      expect((await state<AdminState>("sound-reconnect", "admin")).soundOn.screen).toBe(1),
    );

    drop();
    await vi.waitFor(() => expect(opens()).toBe(2));
    // 古いソケットが外れて（スクリーン1台）、新しいソケットが「音あり」を送り直した
    await vi.waitFor(async () => {
      const admin = await state<AdminState>("sound-reconnect", "admin");
      expect(admin.connections.screen).toBe(1);
      expect(admin.soundOn.screen).toBe(1);
    });

    screen.setSound(false);
    await vi.waitFor(async () =>
      expect((await state<AdminState>("sound-reconnect", "admin")).soundOn.screen).toBe(0),
    );
  });
});
