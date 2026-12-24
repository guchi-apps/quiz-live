import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { byDay, byEvent, inPeriod, totalsOf } from "../src/client/admin/access-model";
import { ACCESS_RETENTION_MS } from "../src/server/access-log";
import { DeniedCap, MAX_DENIED_PER_IP, MAX_DENIED_TOTAL } from "../src/server/denied-cap";
import type { AccessCount, AccessKind, AccessLogResult } from "../src/shared/protocol";
import { ADMIN_KEY, request, setup, socket } from "./helpers";

const registry = () => env.EVENT_REGISTRY.getByName("all");

const auth = (key: string) => ({ headers: { Authorization: `Bearer ${key}` } });

async function accessLog() {
  const response = await request("/api/access", auth(ADMIN_KEY));
  expect(response.status).toBe(200);
  return response.json<AccessLogResult>();
}

/** 記録は応答の後に書くので、件数がそろうまで待つ */
const waitForCounts = (eventId: string, expected: Partial<Record<AccessKind, number>>) =>
  vi.waitFor(async () => {
    const { counts } = await accessLog();
    const totals = totalsOf(counts.filter((row) => row.eventId === eventId));
    expect(totals).toMatchObject(expected);
  });

const join = (eventId: string, requestId: string) =>
  request(`/api/events/${eventId}/participants`, {
    method: "POST",
    body: JSON.stringify({ requestId, nickname: "はなこ" }),
  });

describe("アクセスの記録", () => {
  it("管理者キーでだけ読める", async () => {
    expect((await request("/api/access")).status).toBe(401);
    expect((await request("/api/access", auth("wrong-key"))).status).toBe(401);
    expect((await request("/api/access", { method: "POST", ...auth(ADMIN_KEY) })).status).toBe(405);
    // キーを送って断られた分だけを、大会以外の失敗に数える
    await waitForCounts("", { auth_failed: 1 });
  });

  it("参加登録は、送り直しを数えない", async () => {
    await setup("event-join");
    expect((await join("event-join", "request-id-000000001")).status).toBe(200);
    expect((await join("event-join", "request-id-000000001")).status).toBe(200);
    expect((await join("event-join", "request-id-000000002")).status).toBe(200);
    await waitForCounts("event-join", { join: 2 });
  });

  it("画面の接続を数える。司会画面の小窓は数えない", async () => {
    await setup("event-connect");
    const player = await socket("event-connect", "player");
    const screen = await socket("event-connect", "screen");
    const preview = await socket("event-connect", "screen", "&preview=1");
    const admin = await socket("event-connect", "admin");
    admin.send({ type: "auth", key: ADMIN_KEY });
    await admin.nextState();
    await waitForCounts("event-connect", { player: 1, screen: 1, admin: 1, auth_failed: 0 });
    for (const connection of [player, screen, preview, admin]) connection.close();
  });

  it("司会のキーの間違いを、HTTPとWebSocketの両方で数える", async () => {
    await setup("event-denied");
    const denied = await request("/api/events/event-denied/state?role=admin", auth("wrong-key"));
    expect(denied.status).toBe(401);
    const admin = await socket("event-denied", "admin");
    admin.send({ type: "auth", key: "wrong-key" });
    expect(JSON.parse(await admin.next())).toMatchObject({ code: "unauthorized" });
    await waitForCounts("event-denied", { auth_failed: 2, admin: 0 });
  });

  it("管理者キーだけを通すAPIの間違いも数える", async () => {
    await setup("event-admin-only");
    const before = totalsOf((await accessLog()).counts.filter((row) => row.eventId === ""));
    const path = "/api/events/event-admin-only";
    const wrong = auth("wrong-key");
    expect((await request(`${path}/access-key`, { method: "PUT", ...wrong })).status).toBe(401);
    expect((await request(`${path}/ai-questions`, wrong)).status).toBe(401);
    expect((await request(`${path}/ai-questions`, { method: "POST", ...wrong })).status).toBe(401);
    // キーを送らない分は数えない
    expect((await request(`${path}/ai-questions`)).status).toBe(401);
    await waitForCounts("", { auth_failed: before.auth_failed + 3 });
  });

  it("作成に送られた間違ったキーも数える。キー無しと管理者キーの作成は数えない", async () => {
    const before = totalsOf((await accessLog()).counts.filter((row) => row.eventId === ""));
    expect((await request("/api/events", { method: "POST" })).status).toBe(201);
    expect((await request("/api/events", { method: "POST", ...auth(ADMIN_KEY) })).status).toBe(201);
    expect((await request("/api/events", { method: "POST", ...auth("wrong-key") })).status).toBe(201);
    await waitForCounts("", { auth_failed: before.auth_failed + 1 });
  });

  it("同じIPの失敗の記録は、HTTPもWebSocketも上限まで", async () => {
    await setup("event-capped");
    const headers = { Authorization: "Bearer wrong-key", "CF-Connecting-IP": "203.0.113.7" };
    for (let i = 0; i < MAX_DENIED_PER_IP + 3; i++) {
      const response = await request("/api/events/event-capped/state?role=admin", { headers });
      expect(response.status).toBe(401);
    }
    await waitForCounts("event-capped", { auth_failed: MAX_DENIED_PER_IP });
    for (let i = 0; i < MAX_DENIED_PER_IP + 3; i++) {
      const admin = await socket("event-capped", "admin");
      admin.send({ type: "auth", key: "wrong-key" });
      expect(JSON.parse(await admin.next())).toMatchObject({ code: "unauthorized" });
    }
    await waitForCounts("event-capped", { auth_failed: MAX_DENIED_PER_IP * 2 });
  });

  it("無い大会IDは数えない", async () => {
    // 同じファイルの前のテストの記録が残るので、増えた分で見る
    const before = totalsOf((await accessLog()).counts.filter((row) => row.eventId === ""));
    await request("/api/events/nothing/state?role=admin", auth("wrong-key"));
    await socket("nothing", "player");
    await request("/api/events", auth("wrong-key"));
    await waitForCounts("", { auth_failed: before.auth_failed + 1 });
    expect((await accessLog()).counts.filter((row) => row.eventId === "nothing")).toEqual([]);
  });

  it("同じ時間帯はまとめ、保存期間を過ぎた分は消す", async () => {
    const hour = 3_600_000;
    const now = Math.floor(Date.now() / hour) * hour;
    await registry().countAccess("event-old", "join", now - ACCESS_RETENTION_MS - hour);
    await registry().countAccess("event-old", "join", now + 1);
    await registry().countAccess("event-old", "join", now + 2);
    expect((await accessLog()).counts.filter((row) => row.eventId === "event-old")).toEqual([
      { hour: now, eventId: "event-old", kind: "join", count: 2, lastAt: now + 2 },
    ]);
    const rows = await runInDurableObject(registry(), (_instance, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM access_counts WHERE event_id = 'event-old'").toArray(),
    );
    expect(rows).toHaveLength(1);
  });
});

describe("失敗の記録の上限", () => {
  const hour = 3_600_000;

  it("IPごとに数え、次の時間帯で数え直す", () => {
    const cap = new DeniedCap();
    for (let i = 0; i < MAX_DENIED_PER_IP; i++) expect(cap.allow("a", hour)).toBe(true);
    expect(cap.allow("a", hour * 2 - 1)).toBe(false);
    expect(cap.allow("b", hour)).toBe(true);
    expect(cap.allow("a", hour * 2)).toBe(true);
  });

  it("IPを変えても、全体の上限で止まる", () => {
    const cap = new DeniedCap();
    for (let i = 0; i < MAX_DENIED_TOTAL; i++) expect(cap.allow(`ip-${i}`, hour)).toBe(true);
    expect(cap.allow("another", hour)).toBe(false);
  });
});

describe("記録の集計", () => {
  const at = (day: number, hour: number) => new Date(2026, 0, day, hour).getTime();
  const row = (day: number, hour: number, eventId: string, kind: AccessKind, count: number) =>
    ({ hour: at(day, hour), eventId, kind, count, lastAt: at(day, hour) + 1 }) satisfies AccessCount;
  const rows = [
    row(1, 10, "aaa", "join", 3),
    row(7, 23, "bbb", "player", 5),
    row(8, 0, "", "auth_failed", 1),
    row(8, 9, "aaa", "join", 2),
    row(8, 9, "aaa", "player", 4),
  ];

  it("今日を含む日数で絞る", () => {
    const now = at(8, 12);
    expect(inPeriod(rows, 1, now)).toHaveLength(3);
    expect(inPeriod(rows, 7, now)).toHaveLength(4);
    expect(inPeriod(rows, 30, now)).toHaveLength(5);
  });

  it("日ごとは新しい順、時間帯は早い順", () => {
    const days = byDay(rows);
    expect(days.map((day) => day.day)).toEqual([at(8, 0), at(7, 0), at(1, 0)]);
    expect(days[0]!.totals).toMatchObject({ join: 2, player: 4, auth_failed: 1 });
    expect(days[0]!.hours.map((hour) => hour.hour)).toEqual([at(8, 0), at(8, 9)]);
  });

  it("大会ごとは最後のアクセスが新しい順で、大会以外は最後", () => {
    expect(byEvent(rows).map((entry) => entry.eventId)).toEqual(["aaa", "bbb", ""]);
    expect(byEvent(rows)[0]!.totals).toMatchObject({ join: 5, player: 4 });
  });
});
