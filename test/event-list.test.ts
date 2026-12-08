import { describe, expect, it } from "vitest";
import {
  countByFilter,
  formatTime,
  statusLabel,
  statusOf,
  titleText,
  visibleEvents,
} from "../src/client/admin/events-model";
import type { CreateEventResult, EventListResult, EventSummary } from "../src/shared/protocol";
import { ADMIN_KEY, command, create, request, run, setup, upload, config } from "./helpers";

const list = (key?: string, method = "GET") =>
  request("/api/events", {
    method,
    headers: key === undefined ? {} : { Authorization: `Bearer ${key}` },
  });

async function entry(eventId: string): Promise<EventSummary | undefined> {
  const response = await list(ADMIN_KEY);
  expect(response.status).toBe(200);
  const body = (await response.json()) as EventListResult;
  return body.events.find((event) => event.eventId === eventId);
}

describe("大会の一覧のAPI", () => {
  it("管理キーでだけ読める。アクセスキーでは読めない", async () => {
    await create("list-auth");
    const key = "helper-key-for-list";
    const set = await request("/api/events/list-auth/access-key", {
      method: "PUT",
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      body: JSON.stringify({ accessKey: key }),
    });
    expect(set.status).toBe(200);

    expect((await list()).status).toBe(401);
    expect((await list("wrong")).status).toBe(401);
    expect((await list(key)).status).toBe(401);
    expect((await list(ADMIN_KEY, "DELETE")).status).toBe(405);
    expect((await list(ADMIN_KEY)).status).toBe(200);
  });

  it("画面から作った大会は、設定の前から一覧に載る", async () => {
    const response = await list(ADMIN_KEY, "POST");
    expect(response.status).toBe(201);
    const created = (await response.json()) as CreateEventResult;
    if (!created.ok) throw new Error(created.error);

    expect(await entry(created.eventId)).toMatchObject({
      title: null,
      questions: 0,
      participants: 0,
      phase: "idle",
      ended: false,
    });
  });

  it("設定の保存・進行の操作・データの削除で、要約が新しくなる", async () => {
    const before = Date.now();
    await setup("list-flow");
    const saved = await entry("list-flow");
    expect(saved).toMatchObject({
      title: "テスト大会",
      mode: "individual",
      questions: 2,
      asked: 0,
      // 参加者は設定の保存の後に増えたので、まだ数えていない
      participants: 0,
      phase: "idle",
    });
    expect(saved!.createdAt).toBeGreaterThanOrEqual(before);

    await run("list-flow", { type: "open" });
    expect(await entry("list-flow")).toMatchObject({ phase: "question", asked: 1, participants: 1 });

    // 失敗した操作では書かない（出題中に出題しても変わらない）
    expect((await command("list-flow", { type: "reveal" })).status).toBe(409);

    const deleted = await request("/api/events/list-flow/data", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(deleted.status).toBe(200);
    expect(await entry("list-flow")).toMatchObject({
      title: null,
      participants: 0,
      ended: true,
      createdAt: saved!.createdAt,
    });
  });

  it("作成されていない大会は載らない", async () => {
    expect((await upload("list-none", config({ title: "" }))).status).toBe(400);
    expect((await command("list-missing", { type: "idle" })).status).toBe(404);
    expect(await entry("list-missing")).toBeUndefined();
  });
});

const summary = (overrides: Partial<EventSummary>): EventSummary => ({
  eventId: "abc234",
  createdAt: 0,
  updatedAt: 0,
  title: "大会",
  mode: "individual",
  questions: 20,
  asked: 0,
  participants: 0,
  phase: "idle",
  ended: false,
  ...overrides,
});

describe("大会の一覧の表示", () => {
  const events = [
    summary({ eventId: "live01", phase: "question", asked: 5, title: "年末感謝祭" }),
    summary({ eventId: "ready1", title: "新人歓迎会" }),
    summary({ eventId: "setup1", title: null, mode: null, questions: 0 }),
    summary({ eventId: "ended1", title: null, ended: true }),
    summary({ eventId: "ended2", title: null, ended: true }),
  ];

  it("状態を分ける", () => {
    expect(events.map(statusOf)).toEqual(["live", "ready", "setup", "ended", "ended"]);
    expect(statusLabel(events[0]!)).toBe("進行中 5/20問");
    expect(titleText(events[2]!)).toBe("（設定がまだありません）");
    expect(titleText(events[3]!)).toBe("（削除済み）");
    // ランキングの表示中も進行中に数える
    expect(statusOf(summary({ phase: "ranking" }))).toBe("live");
  });

  it("状態ごとに数え、絞り込みと検索ができる", () => {
    expect(countByFilter(events)).toEqual({ all: 5, live: 1, prep: 2, ended: 2 });
    expect(visibleEvents(events, "prep", "").map((e) => e.eventId)).toEqual(["ready1", "setup1"]);
    expect(visibleEvents(events, "all", " 歓迎 ").map((e) => e.eventId)).toEqual(["ready1"]);
    expect(visibleEvents(events, "all", "ENDED").map((e) => e.eventId)).toEqual([
      "ended1",
      "ended2",
    ]);
    expect(visibleEvents(events, "live", "歓迎")).toEqual([]);
  });

  it("日時は今日・今年・それより前で書き分ける", () => {
    const now = new Date(2026, 11, 8, 20, 0).getTime();
    expect(formatTime(new Date(2026, 11, 8, 9, 5).getTime(), now)).toBe("今日 09:05");
    expect(formatTime(new Date(2026, 10, 23, 20, 10).getTime(), now)).toBe("11/23 20:10");
    expect(formatTime(new Date(2025, 0, 2, 3, 4).getTime(), now)).toBe("2025/01/02 03:04");
  });
});
