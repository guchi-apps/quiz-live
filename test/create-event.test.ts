import { describe, expect, it } from "vitest";
import type { AdminState, CreateEventResult } from "../src/shared/protocol";
import { ACCESS_KEY_LENGTH, ipBlock } from "../src/server/auth";
import { MAX_CREATES_PER_HOUR } from "../src/server/event-registry";
import { ADMIN_KEY, request } from "./helpers";

let ipCount = 0;
/** 回数の制限が他のテストへ響かないように、テストごとに別のIPから送る */
const nextIp = () => `198.51.100.${++ipCount}`;

const createFrom = (ip: string, headers: Record<string, string> = {}) =>
  request("/api/events", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, ...headers },
  });

async function created(response: Response) {
  expect(response.status).toBe(201);
  const result = (await response.json()) as CreateEventResult;
  if (!result.ok) throw new Error(result.error);
  return result;
}

const adminStateWith = (eventId: string, key: string, ip: string) =>
  request(`/api/events/${eventId}/state?role=admin`, {
    headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": ip },
  });

describe("大会の作成", () => {
  it("キー無しで作れ、決まったアクセスキーで開ける", async () => {
    const ip = nextIp();
    const result = await created(await createFrom(ip));
    expect(result.admin).toBe(false);
    expect(result.accessKey).toMatch(new RegExp(`^[a-z2-9]{${ACCESS_KEY_LENGTH}}$`));
    expect(result.accessKey).not.toMatch(/[01oli]/);

    const opened = await adminStateWith(result.eventId, result.accessKey, ip);
    expect(opened.status).toBe(200);
    const state = (await opened.json()) as AdminState;
    expect(state.canSetAccessKey).toBe(false);
    expect(state.hasAccessKey).toBe(true);
    // ほかの大会には使えない
    const other = await created(await createFrom(ip));
    expect(other.accessKey).not.toBe(result.accessKey);
    expect((await adminStateWith(other.eventId, result.accessKey, ip)).status).toBe(401);
  });

  it("管理者キーで作ったときも、アクセスキーを決める", async () => {
    const ip = nextIp();
    const result = await created(await createFrom(ip, { Authorization: `Bearer ${ADMIN_KEY}` }));
    expect(result.admin).toBe(true);
    expect((await adminStateWith(result.eventId, result.accessKey, ip)).status).toBe(200);
    expect((await adminStateWith(result.eventId, ADMIN_KEY, ip)).status).toBe(200);
  });

  it("作った人のアクセスキーでは、一覧とアクセスキーの変更はできない", async () => {
    const ip = nextIp();
    const { eventId, accessKey } = await created(await createFrom(ip));
    const holder = { Authorization: `Bearer ${accessKey}`, "CF-Connecting-IP": ip };
    expect((await request("/api/events", { headers: holder })).status).toBe(401);
    const change = await request(`/api/events/${eventId}/access-key`, {
      method: "PUT",
      headers: holder,
      body: JSON.stringify({ accessKey: "taken-over" }),
    });
    expect(change.status).toBe(401);
  });

  it("同じIPから作れるのは1時間に決まった件数まで。ほかのIPと管理者キーは止めない", async () => {
    const ip = nextIp();
    for (let i = 0; i < MAX_CREATES_PER_HOUR; i++) await created(await createFrom(ip));
    expect((await createFrom(ip)).status).toBe(429);
    // 間違った管理者キーでは制限を外さない
    expect((await createFrom(ip, { Authorization: "Bearer wrong" })).status).toBe(429);
    await created(await createFrom(nextIp()));
    await created(await createFrom(ip, { Authorization: `Bearer ${ADMIN_KEY}` }));
  });

  it("IPv6は/64ごとに数える", async () => {
    const base = `2001:db8:${++ipCount}:1`;
    for (let i = 0; i < MAX_CREATES_PER_HOUR; i++) await created(await createFrom(`${base}::${i + 1}`));
    expect((await createFrom(`${base}:0:0:0:ffff`)).status).toBe(429);
    await created(await createFrom(`2001:db8:${ipCount}:2::1`));
  });

  it("以前の画面（アクセスキーを決めて送る）からは作らず、再読み込みを案内する", async () => {
    const ip = nextIp();
    const post = (headers: Record<string, string>) =>
      request("/api/events", {
        method: "POST",
        headers: { "CF-Connecting-IP": ip, ...headers },
        body: JSON.stringify({ accessKey: "old-screen" }),
      });
    for (let i = 0; i < MAX_CREATES_PER_HOUR + 1; i++) {
      const response = await post({ Authorization: "Bearer old-create-key" });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("再読み込み") });
    }
    // 断った分は、作成の回数に数えない
    await created(await createFrom(ip));
    // 管理者キーで入っている以前の画面は、管理者キーで開けるので作る
    await created(await post({ Authorization: `Bearer ${ADMIN_KEY}` }));
  });

  it("作るのはPOSTだけ", async () => {
    expect((await request("/api/events", { method: "PUT" })).status).toBe(405);
    // 大会を作るためのキーのAPIは無くした
    expect((await request("/api/create-key", { headers: { Authorization: `Bearer ${ADMIN_KEY}` } })).status).toBe(404);
  });
});

describe("IPのまとめ方", () => {
  it("IPv4はそのまま、IPv6は上位64ビットにまとめる", () => {
    expect(ipBlock("192.0.2.1")).toBe("192.0.2.1");
    expect(ipBlock("2001:DB8:0:1::5")).toBe("2001:db8:0:1::/64");
    expect(ipBlock("2001:db8:0:1:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:0:1::/64");
    expect(ipBlock("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBlock("::1")).toBe("0:0:0:0::/64");
    expect(ipBlock("::ffff:192.0.2.1")).toBe("::ffff:192.0.2.1");
  });
});
