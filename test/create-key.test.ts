import { beforeEach, describe, expect, it } from "vitest";
import type { AdminState, CreateEventResult, CreateKeyStatus } from "../src/shared/protocol";
import { MAX_CREATE_KEY_FAILURES } from "../src/server/event-registry";
import { ADMIN_KEY, request } from "./helpers";

const admin = { Authorization: `Bearer ${ADMIN_KEY}` };

let ipCount = 0;
/** 失敗回数の制限が他のテストへ響かないように、テストごとに別のIPから送る */
let ip = "";

const createKeyApi = (method: string, body?: unknown, headers: HeadersInit = admin) =>
  request("/api/create-key", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const createWith = (key: string, body?: unknown, from = ip) =>
  request("/api/events", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": from },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function created(response: Response) {
  expect(response.status).toBe(201);
  const result = (await response.json()) as CreateEventResult;
  if (!result.ok) throw new Error(result.error);
  return result;
}

const adminStateWith = async (eventId: string, key: string) =>
  request(`/api/events/${eventId}/state?role=admin`, {
    headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": ip },
  });

beforeEach(async () => {
  ip = `192.0.2.${++ipCount}`;
  expect((await createKeyApi("DELETE")).status).toBe(200);
});

describe("大会を作るためのキー", () => {
  it("決めるまでは、管理キー以外では作れない", async () => {
    expect(await (await createKeyApi("GET")).json()).toEqual({
      ok: true,
      enabled: false,
    } satisfies CreateKeyStatus);
    expect((await createWith("1234", { accessKey: "room-key" })).status).toBe(401);
  });

  it("決めると、そのキーで作れ、作った大会は決めたアクセスキーで開ける", async () => {
    expect((await createKeyApi("PUT", { createKey: "1234" })).status).toBe(200);
    expect(((await (await createKeyApi("GET")).json()) as CreateKeyStatus).enabled).toBe(true);

    const result = await created(await createWith("1234", { accessKey: "room-key" }));
    expect(result.admin).toBe(false);

    const opened = await adminStateWith(result.eventId, "room-key");
    expect(opened.status).toBe(200);
    // アクセスキーで入っているので、キーを変えるなど管理者の操作はできない
    expect(await opened.json()).toMatchObject({
      hasAccessKey: true,
      canSetAccessKey: false,
    } satisfies Partial<AdminState>);
    // 作成用のキーでは、その大会も開けない
    expect((await adminStateWith(result.eventId, "1234")).status).toBe(401);
  });

  it("作成用のキーで作るときは、その大会のアクセスキーが要る", async () => {
    await createKeyApi("PUT", { createKey: "1234" });
    expect((await createWith("1234")).status).toBe(400);
    expect((await createWith("1234", { accessKey: "ab" })).status).toBe(400);
    expect((await createWith("1234", { accessKey: "has space" })).status).toBe(400);
  });

  it("管理キーでも作れ、アクセスキーは省ける", async () => {
    await createKeyApi("PUT", { createKey: "1234" });
    const plain = await created(await createWith(ADMIN_KEY));
    expect(plain.admin).toBe(true);
    expect(await (await adminStateWith(plain.eventId, ADMIN_KEY)).json()).toMatchObject({
      hasAccessKey: false,
      canSetAccessKey: true,
    });

    const keyed = await created(await createWith(ADMIN_KEY, { accessKey: "room-key" }));
    expect(keyed.admin).toBe(true);
    expect((await adminStateWith(keyed.eventId, "room-key")).status).toBe(200);
  });

  it("作成用のキーでは、一覧・キーの変更・アクセスキーの変更はできない", async () => {
    await createKeyApi("PUT", { createKey: "1234" });
    const { eventId } = await created(await createWith("1234", { accessKey: "room-key" }));
    const holder = { Authorization: "Bearer 1234" };
    expect((await request("/api/events", { headers: holder })).status).toBe(401);
    expect((await createKeyApi("GET", undefined, holder)).status).toBe(401);
    expect((await createKeyApi("PUT", { createKey: "9999" }, holder)).status).toBe(401);
    expect((await createKeyApi("DELETE", undefined, holder)).status).toBe(401);
    const change = (headers: HeadersInit) =>
      request(`/api/events/${eventId}/access-key`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ accessKey: "taken-over" }),
      });
    expect((await change(holder)).status).toBe(401);
    expect((await change({ Authorization: "Bearer room-key" })).status).toBe(401);
  });

  it("変えると前のキーは使えず、止めると作れなくなる", async () => {
    await createKeyApi("PUT", { createKey: "1234" });
    await createKeyApi("PUT", { createKey: "5678" });
    expect((await createWith("1234", { accessKey: "room-key" })).status).toBe(401);
    await created(await createWith("5678", { accessKey: "room-key" }));

    expect((await createKeyApi("DELETE")).status).toBe(200);
    expect((await createWith("5678", { accessKey: "room-key" })).status).toBe(401);
  });

  it("決めるキーは半角4〜64文字", async () => {
    expect((await createKeyApi("PUT", { createKey: "123" })).status).toBe(400);
    expect((await createKeyApi("PUT", { createKey: "12 34" })).status).toBe(400);
    expect((await createKeyApi("PUT", {})).status).toBe(400);
    expect((await createKeyApi("POST")).status).toBe(405);
  });

  it("同じIPで間違え続けると1分止まる。ほかのIPと管理キーは止めない", async () => {
    await createKeyApi("PUT", { createKey: "1234" });
    for (let i = 0; i < MAX_CREATE_KEY_FAILURES; i++) {
      expect((await createWith("0000", { accessKey: "room-key" })).status).toBe(401);
    }
    expect((await createWith("1234", { accessKey: "room-key" })).status).toBe(429);
    await created(await createWith("1234", { accessKey: "room-key" }, `${ip}0`));
    await created(await createWith(ADMIN_KEY, { accessKey: "room-key" }));
  });
});
