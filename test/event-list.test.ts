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
import { env, runInDurableObject } from "cloudflare:test";
import { REGISTRY_NAME } from "../src/server/event-registry";
import { ADMIN_KEY, command, create, request, run, setup, stubOf, upload, config } from "./helpers";

const list = (key?: string, method = "GET") =>
  request("/api/events", {
    method,
    headers: key === undefined ? {} : { Authorization: `Bearer ${key}` },
  });

const registry = () => env.EVENT_REGISTRY.getByName(REGISTRY_NAME);

async function entry(eventId: string): Promise<EventSummary | undefined> {
  const response = await list(ADMIN_KEY);
  expect(response.status).toBe(200);
  const body = (await response.json()) as EventListResult;
  return body.events.find((event) => event.eventId === eventId);
}

describe("大会の一覧のAPI", () => {
  it("管理者キーでだけ読める。アクセスキーでは読めない", async () => {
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
    // 削除しても、大会名・問題数・参加者数は台帳に残す
    expect(await entry("list-flow")).toMatchObject({
      title: "テスト大会",
      questions: 2,
      participants: 1,
      ended: true,
      createdAt: saved!.createdAt,
    });
  });

  it("作成の時刻を持たない大会（この機能より前の大会）は、作成日時が不明になる", async () => {
    await create("list-old");
    await runInDurableObject(stubOf("list-old"), (_, state) => {
      state.storage.kv.delete("createdAt");
    });
    const opened = await request("/api/events/list-old/config", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(opened.status).toBe(200);
    expect(await entry("list-old")).toMatchObject({ createdAt: null, title: null });
  });

  it("設定を読み出しても、最後の操作の時刻は進まない", async () => {
    const read = async (eventId: string) => {
      const response = await request(`/api/events/${eventId}/config`, {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      });
      expect(response.status).toBe(200);
    };
    await setup("list-read");
    await run("list-read", { type: "open" });
    const operated = (await entry("list-read"))!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await read("list-read");
    expect(await entry("list-read")).toEqual(operated);

    // 台帳に無い大会（この機能より前の大会）は載るが、いつ操作したかは分からない
    await runInDurableObject(registry(), (_, state) => {
      state.storage.sql.exec("DELETE FROM events WHERE event_id = ?", "list-read");
    });
    await read("list-read");
    const listed = (await entry("list-read"))!;
    expect(listed).toMatchObject({ updatedAt: null, asked: 1 });
    expect(statusOf(listed, Date.now())).toBe("done");

    await run("list-read", { type: "idle" });
    expect((await entry("list-read"))!.updatedAt).toEqual(expect.any(Number));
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
  const now = new Date(2026, 11, 8, 20, 0).getTime();
  const hour = 60 * 60 * 1000;
  const events = [
    summary({ eventId: "live01", phase: "question", asked: 5, title: "年末感謝祭", updatedAt: now - hour }),
    summary({ eventId: "ready1", title: "新人歓迎会", updatedAt: now - 48 * hour }),
    summary({ eventId: "setup1", title: null, mode: null, questions: 0 }),
    summary({ eventId: "ended1", title: "秋の交流会", ended: true }),
    summary({ eventId: "done01", phase: "ranking", asked: 20, updatedAt: now - 25 * hour }),
  ];

  it("状態を分ける", () => {
    expect(events.map((event) => statusOf(event, now))).toEqual([
      "live",
      "ready",
      "setup",
      "ended",
      "done",
    ]);
    expect(statusLabel(events[0]!, now)).toBe("進行中 5/20問");
    expect(statusLabel(events[4]!, now)).toBe("実施済み");
    expect(titleText(events[2]!)).toBe("（設定がまだありません）");
    expect(titleText(events[3]!)).toBe("秋の交流会");
    expect(titleText(summary({ title: null, ended: true }))).toBe("（大会名は残っていません）");
    // 出題した後に待機へ戻した大会も、24時間は進行中に数える
    expect(statusOf(summary({ asked: 3, updatedAt: now - hour }), now)).toBe("live");
  });

  it("状態ごとに数え、絞り込みと検索ができる", () => {
    expect(countByFilter(events, now)).toEqual({ all: 5, live: 1, prep: 2, ended: 2 });
    const ids = (filter: Parameters<typeof visibleEvents>[1], query: string) =>
      visibleEvents(events, filter, query, now).map((event) => event.eventId);
    expect(ids("prep", "")).toEqual(["ready1", "setup1"]);
    expect(ids("ended", "")).toEqual(["ended1", "done01"]);
    expect(ids("all", " 歓迎 ")).toEqual(["ready1"]);
    expect(ids("all", "LIVE")).toEqual(["live01"]);
    expect(ids("live", "歓迎")).toEqual([]);
  });

  it("日時は今日・今年・それより前で書き分ける", () => {
    expect(formatTime(null, now)).toBe("不明");
    expect(formatTime(new Date(2026, 11, 8, 9, 5).getTime(), now)).toBe("今日 09:05");
    expect(formatTime(new Date(2026, 10, 23, 20, 10).getTime(), now)).toBe("11/23 20:10");
    expect(formatTime(new Date(2025, 0, 2, 3, 4).getTime(), now)).toBe("2025/01/02 03:04");
  });
});
