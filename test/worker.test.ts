import { describe, expect, it } from "vitest";
import packageJson from "../package.json";
import { isValidEventId } from "../src/event-id";
import type { AdminState, PlayerState, ScreenState } from "../src/shared/protocol";
import { ADMIN_KEY, create, request, setup, socket, run } from "./helpers";

describe("大会のWebSocket", () => {
  it("大会ごとに別のDurable Objectへつながる", async () => {
    await setup("event-a");
    await create("event-b");

    const a = await socket("event-a", "screen");
    const b = await socket("event-b", "screen");

    expect(await a.nextState()).toMatchObject({ configured: true, participantCount: 1 });
    expect(await b.nextState()).toMatchObject({
      configured: false,
      participantCount: 0,
      version: packageJson.version,
    });
    a.close();
    b.close();
  });

  it("役割ごとに、状態が変わるたびに配る", async () => {
    const participantId = await setup("event-push");
    const player = await socket("event-push", "player");
    const screen = await socket("event-push", "screen");
    const admin = await socket("event-push", "admin");
    player.send({ type: "hello", participantId });
    admin.send({ type: "auth", key: ADMIN_KEY });
    expect(await player.nextState<PlayerState>()).toMatchObject({
      phase: "idle",
      me: { nickname: "たろう", answer: null },
    });
    await admin.nextState();
    await screen.nextState();

    await run("event-push", { type: "open" });
    const question = (await player.nextState<PlayerState>((s) => s.phase === "question"))
      .question!;
    expect(question).toMatchObject({ number: 1, total: 2, text: "1問目" });
    expect(question.remainingMs).toBeGreaterThan(14000);
    expect(question.graceRemainingMs).toBe(10000);

    player.send({ type: "answer", answerId: "answer-0001", round: question.round, choice: 3 });
    expect(JSON.parse(await player.next())).toEqual({
      type: "answerResult",
      result: { answerId: "answer-0001", round: question.round, status: "accepted", choice: 3 },
    });
    // 回答数はスクリーンと司会へ後から届く
    await screen.nextState<ScreenState>((s) => s.answeredCount === 1);
    const counted = await admin.nextState<AdminState>((s) => s.answeredCount === 1);
    expect(counted.current).toEqual({ answer: 3, counts: [0, 0, 1, 0] });
    expect(counted.connections).toEqual({ player: 1, screen: 1, admin: 1 });

    for (const connection of [player, screen, admin]) connection.close();
  });

  it("司会は管理キーが合うまで何も受け取れない", async () => {
    await setup("event-auth");
    const admin = await socket("event-auth", "admin");
    admin.send({ type: "auth", key: "wrong" });
    expect(JSON.parse(await admin.next())).toEqual({ type: "error", code: "unauthorized" });
  });

  it("鍵を送らない司会の接続は5本まで。古いものから閉じ、認証は通る", async () => {
    await create("event-pending");
    const authed = await socket("event-pending", "admin");
    authed.send({ type: "auth", key: ADMIN_KEY });
    await authed.nextState();

    const pending: Awaited<ReturnType<typeof socket>>[] = [];
    for (let i = 0; i < 5; i++) pending.push(await socket("event-pending", "admin"));
    const closed = new Promise<number>((resolve) =>
      pending[0]!.ws.addEventListener("close", (event) => resolve(event.code)),
    );
    const latest = await socket("event-pending", "admin");
    expect(await closed).toBe(1008);

    latest.send({ type: "auth", key: ADMIN_KEY });
    // 認証済みの接続は数にも対象にも入らない
    const state = await latest.nextState<AdminState>((s) => s.connections.admin === 2);
    expect(state.role).toBe("admin");

    for (const connection of [authed, latest, ...pending.slice(1)]) connection.close();
  });

  it("pingにpongを返す", async () => {
    await create("event-ping");
    const connection = await socket("event-ping", "player");
    connection.ws.send("ping");
    expect(await connection.next()).toBe("pong");
    connection.close();
  });

  it("WebSocket以外の要求は426", async () => {
    expect((await request("/api/events/demo/ws")).status).toBe(426);
  });

  it("使えない大会IDは400", async () => {
    expect((await request("/api/events/Bad_ID/ws")).status).toBe(400);
    expect(isValidEventId("a".repeat(32))).toBe(true);
    expect(isValidEventId("a".repeat(33))).toBe(false);
    expect(isValidEventId("-a")).toBe(false);
  });
});

describe("版の確認", () => {
  it("package.jsonの版を返す", async () => {
    const response = await request("/api/app-version");
    expect(await response.json()).toMatchObject({ version: expect.any(String) });
  });
});
