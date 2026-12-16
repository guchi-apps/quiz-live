import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { screenOf } from "../src/client/player/model";
import { isValidEventId, newEventId } from "../src/event-id";
import { CLOSE_NOT_FOUND, type CreateEventResult } from "../src/shared/protocol";
import { ADMIN_KEY, config, request, socket, state, stubOf, upload } from "./helpers";

const headers = { Authorization: `Bearer ${ADMIN_KEY}` };

const createByApi = (init: RequestInit = { method: "POST", headers }) =>
  request("/api/events", init);

const statusOf = async (path: string, method = "GET", body?: unknown) =>
  (
    await request(`/api/events/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  ).status;

describe("大会の作成", () => {
  it("手で入力しやすい6文字のIDを作る", () => {
    for (let i = 0; i < 200; i++) {
      const id = newEventId();
      expect(id).toMatch(/^[a-hjkmnp-z2-9]{6}$/);
      expect(isValidEventId(id)).toBe(true);
    }
  });

  it("作成した大会は、設定を読み込む前でも開ける", async () => {
    const response = await createByApi();
    expect(response.status).toBe(201);
    const result = (await response.json()) as CreateEventResult;
    if (!result.ok) throw new Error(result.error);

    expect(await state(result.eventId, "admin")).toMatchObject({ configured: false });
    // 同じIDは2度作れない
    expect(await stubOf(result.eventId).create()).toBe(false);
  });

  it("キー無しでも作れ、POST以外は断る", async () => {
    const anonymous = { "CF-Connecting-IP": "203.0.113.9" };
    expect((await createByApi({ method: "POST", headers: anonymous })).status).toBe(201);
    const wrong = { ...anonymous, Authorization: "Bearer wrong" };
    expect((await createByApi({ method: "POST", headers: wrong })).status).toBe(201);
    expect((await createByApi({ method: "PUT", headers })).status).toBe(405);
  });
});

describe("作成されていない大会", () => {
  it("どの操作も404で断り、断った後も作成済みにならない", async () => {
    const answer = { participantId: "someone", answerId: "answer-0001", round: 1, choice: 1 };
    const join = { requestId: "request-id-000001", nickname: "はなこ", code: "123456" };
    for (const [path, method, body] of [
      ["state?role=admin", "GET"],
      ["state?role=player", "GET"],
      ["config", "PUT", config()],
      ["commands", "POST", { type: "idle" }],
      ["commands", "POST", { type: "resetAll" }],
      ["export?kind=ranking", "GET"],
      ["data", "DELETE"],
      ["answers", "POST", answer],
      ["participants", "POST", join],
      ["recover", "POST", join],
    ] as const) {
      expect(await statusOf(`nothing/${path}`, method, body), `${method} ${path}`).toBe(404);
    }
    expect(await statusOf("nothing/state?role=screen")).toBe(404);
  });

  it("WebSocketは理由を伝えて閉じる", async () => {
    for (const role of ["player", "screen", "admin"] as const) {
      const connection = await socket("nothing-ws", role);
      const closed = new Promise<number>((resolve) =>
        connection.ws.addEventListener("close", (event) => resolve(event.code)),
      );
      expect(JSON.parse(await connection.next())).toEqual({ type: "error", code: "not_found" });
      expect(await closed).toBe(CLOSE_NOT_FOUND);
    }
  });

  it("参加者画面は「大会がありません」を出す", () => {
    const screen = screenOf({
      state: null,
      hasIdentity: true,
      teamCode: null,
      recovering: false,
      showingCode: true,
      missing: true,
    });
    expect(screen).toMatchObject({ name: "message" });
    expect(screen.message).toContain("大会がありません");
  });
});

describe("作成の印を付ける前からの大会", () => {
  const removeMark = (eventId: string) =>
    runInDurableObject(stubOf(eventId), (_instance, ctx) => {
      ctx.storage.kv.delete("created");
    });

  it("設定が読み込まれていれば使える", async () => {
    await upload("old-configured", config());
    await removeMark("old-configured");
    expect(await state("old-configured", "admin")).toMatchObject({ configured: true });
  });

  it("データを削除した大会は使え、設定を読み込み直せる", async () => {
    await upload("old-ended", config());
    expect(await statusOf("old-ended/data", "DELETE")).toBe(200);
    await removeMark("old-ended");
    expect(await state("old-ended", "admin")).toMatchObject({ ended: true });
    expect(await statusOf("old-ended/config", "PUT", config())).toBe(200);
  });
});
