import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { isValidEventId } from "../src/event-id";

const request = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`https://example.com${path}`, init));

/** 大会のWebSocketへつなぎ、次の1通を待つ関数と一緒に返す。 */
async function connect(eventId: string) {
  const response = await request(`/api/events/${eventId}/ws`, {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const next = () =>
    new Promise<string>((resolve) =>
      socket.addEventListener("message", (event) => resolve(event.data as string), {
        once: true,
      }),
    );
  const first = next();
  socket.accept();
  return { socket, next, hello: JSON.parse(await first) as unknown };
}

describe("大会のWebSocket", () => {
  it("大会ごとに別のDurable Objectへつながる", async () => {
    const a1 = await connect("event-a");
    const a2 = await connect("event-a");
    const b1 = await connect("event-b");

    expect(a1.hello).toEqual({ type: "hello", connections: 1 });
    expect(a2.hello).toEqual({ type: "hello", connections: 2 });
    expect(b1.hello).toEqual({ type: "hello", connections: 1 });

    for (const { socket } of [a1, a2, b1]) socket.close(1000);
  });

  it("pingにpongを返す", async () => {
    const { socket, next } = await connect("event-ping");
    const reply = next();
    socket.send("ping");
    expect(await reply).toBe("pong");
    socket.close(1000);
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
