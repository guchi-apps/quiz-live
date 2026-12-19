import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { connect, type Connection, type SocketLike } from "../src/client/common/connection";
import { selectRows, type PlayerRow } from "../src/client/admin/players-model";
import { answerTime } from "../src/server/answer-time";
import { QuizEvent } from "../src/server/quiz-event";
import type {
  AdminState,
  AnswerResult,
  PlayerState,
  PlayersResult,
  ScreenState,
} from "../src/shared/protocol";
import { env } from "cloudflare:workers";
import { ADMIN_KEY, elapse, request, run, setup, state, stubOf } from "./helpers";

describe("回答時間の求め方", () => {
  it("受け付けた時刻から、押してから送るまでと往復時間の半分を引く", () => {
    expect(answerTime(1000, 6000, { heldMs: 1000, rttMs: 400 })).toBe(3800);
  });

  it("計測値が無ければ、受け付けた時刻までを回答時間にする", () => {
    expect(answerTime(1000, 6000, {})).toBe(5000);
  });

  it("出題より前にも、受け付けた時刻より後にもならない", () => {
    expect(answerTime(1000, 6000, { heldMs: 60_000 })).toBe(0);
    expect(answerTime(6000, 1000, {})).toBe(0);
  });

  it("往復時間は上限で切り詰める（大きな値で回答時間を縮めさせない）", () => {
    expect(answerTime(0, 10_000, { rttMs: 60_000 })).toBe(10_000 - 1500);
  });
});

async function post(eventId: string, body: Record<string, unknown>): Promise<AnswerResult> {
  const response = await request(`/api/events/${eventId}/answers`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

describe("回答時間の記録と表示", () => {
  it("出題時刻を基準に記録し、司会の参加者・順位・CSVに出す", async () => {
    const participantId = await setup("at-flow");
    await run("at-flow", { type: "open" });
    const { round } = (await state<ScreenState>("at-flow", "screen")).question!;
    // 出題から5秒後に届いた回答。押してから送るまで1秒、往復0.4秒
    await elapse("at-flow", 5000);
    const result = await post("at-flow", {
      participantId,
      answerId: "answer-time-1",
      round,
      choice: 3,
      heldMs: 1000,
      rttMs: 400,
    });
    expect(result.status).toBe("accepted");

    const recorded = await runInDurableObject(stubOf("at-flow"), (_instance, ctx) =>
      ctx.storage.sql.exec<{ elapsed_ms: number }>("SELECT elapsed_ms FROM answers").one().elapsed_ms,
    );
    // 5000 − 1000 − 200。テストの実行にかかった分だけ長くなりうる
    expect(recorded).toBeGreaterThanOrEqual(3800);
    expect(recorded).toBeLessThan(4300);

    await run("at-flow", { type: "close" }, { type: "reveal" }, { type: "highlight" });
    const players: PlayersResult = await (
      await request("/api/events/at-flow/players", { headers: { Authorization: `Bearer ${ADMIN_KEY}` } })
    ).json();
    expect(players.players[0]!.times).toEqual([recorded]);
    expect(players.players[0]!.time).toBe(recorded);

    const admin = await state<AdminState>("at-flow", "admin");
    expect(admin.ranking.entries[0]!.time).toBe(recorded);

    const csv = await (
      await request("/api/events/at-flow/export?kind=ranking", {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).text();
    expect(csv).toContain(`,1,1,${(recorded / 1000).toFixed(2)}\r\n`);
  });

  it("設定がオフなら、スクリーンと参加者には回答時間を送らない", async () => {
    const participantId = await setup("at-off");
    await run("at-off", { type: "open" });
    const { round } = (await state<ScreenState>("at-off", "screen")).question!;
    await post("at-off", { participantId, answerId: "answer-time-2", round, choice: 3 });
    await run("at-off", { type: "close" }, { type: "reveal" }, { type: "highlight" });
    const player = await state<PlayerState>("at-off", "player", participantId);
    expect(player.showAnswerTime).toBe(false);
    expect(player.me!.answerTime).toBeUndefined();
    expect(player.me!.standing!.time).toBeUndefined();

    await run("at-off", { type: "ranking" });
    const screen = await state<ScreenState>("at-off", "screen");
    expect(screen.ranking!.entries[0]!.time).toBeUndefined();

    // 初期値（出さない）は保存しない
    const stored = await runInDurableObject(stubOf("at-off"), (_instance, ctx) =>
      ctx.storage.kv.get<Record<string, unknown>>("config"),
    );
    expect(stored).not.toHaveProperty("showAnswerTime");
  });

  it("設定がオンなら、参加者に自分の秒数と合計、スクリーンのランキングに合計を出す", async () => {
    const participantId = await setup("at-on", { showAnswerTime: true });
    await run("at-on", { type: "open" });
    const { round } = (await state<ScreenState>("at-on", "screen")).question!;
    await elapse("at-on", 2000);
    await post("at-on", { participantId, answerId: "answer-time-3", round, choice: 3, heldMs: 0, rttMs: 0 });
    await run("at-on", { type: "close" }, { type: "reveal" }, { type: "highlight" });

    const player = await state<PlayerState>("at-on", "player", participantId);
    expect(player.showAnswerTime).toBe(true);
    expect(player.me!.answerTime).toBeGreaterThanOrEqual(2000);
    expect(player.me!.standing!.time).toBe(player.me!.answerTime);

    await run("at-on", { type: "ranking" });
    const screen = await state<ScreenState>("at-on", "screen");
    expect(screen.ranking!.entries[0]!.time).toBe(player.me!.answerTime);
  });

  it("列の無い既存の大会でも、起動時に列を足して回答を受け付ける", async () => {
    const participantId = await setup("at-legacy");
    await run("at-legacy", { type: "open" });
    const { round } = (await state<ScreenState>("at-legacy", "screen")).question!;
    // 列を足す前の大会（回答が1件残っている）を作り、起動し直す
    await runInDurableObject(stubOf("at-legacy"), (_instance, ctx) => {
      ctx.storage.sql.exec("INSERT INTO answers (participant_id, question, choice, received_at) VALUES ('old', 2, 1, 0)");
      ctx.storage.sql.exec("ALTER TABLE answers DROP COLUMN elapsed_ms");
      new QuizEvent(ctx, env);
      const columns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(answers)").toArray();
      expect(columns.map(({ name }) => name)).toContain("elapsed_ms");
    });
    const result = await post("at-legacy", { participantId, answerId: "answer-time-6", round, choice: 3 });
    expect(result.status).toBe("accepted");
  });

  it("押し直せる大会では、最後に押した回答の時間にする", async () => {
    const participantId = await setup("at-change", { allowChange: true });
    await run("at-change", { type: "open" });
    const { round } = (await state<ScreenState>("at-change", "screen")).question!;
    await elapse("at-change", 3000);
    await post("at-change", { participantId, answerId: "answer-time-4", round, choice: 1, heldMs: 0 });
    await elapse("at-change", 3000);
    await post("at-change", { participantId, answerId: "answer-time-5", round, choice: 3, heldMs: 0 });
    const recorded = await runInDurableObject(stubOf("at-change"), (_instance, ctx) =>
      ctx.storage.sql.exec<{ elapsed_ms: number }>("SELECT elapsed_ms FROM answers").one().elapsed_ms,
    );
    expect(recorded).toBeGreaterThanOrEqual(6000);
  });
});

describe("端末での計測", () => {
  let connection: Connection | undefined;
  afterEach(() => connection?.close());

  it("押してから送るまでの時間と、pingで測った往復時間を回答に添える", async () => {
    let clock = 10_000;
    const sent: string[] = [];
    const listeners: Record<string, ((event: { data?: unknown; code?: number }) => void)[]> = {};
    const emit = (type: string, event: { data?: unknown } = {}) =>
      listeners[type]?.forEach((listener) => listener(event));
    const socket: SocketLike = {
      send: (data) => void sent.push(data),
      close: () => {},
      addEventListener: (type, listener) => void (listeners[type] ??= []).push(listener),
    };
    connection = connect({
      eventId: "at-client",
      role: "player",
      baseUrl: "https://example.com",
      participantId: () => "p1",
      onState: () => {},
      createSocket: () => socket,
      storage: null,
      now: () => clock,
      timing: { pingMs: 60_000, silenceMs: 120_000, retryMs: 30 },
    });
    emit("open");

    // 問題が届いたときの測り直し。往復120ms
    connection.measure();
    expect(sent.at(-1)).toBe("ping");
    clock += 120;
    emit("message", { data: "pong" });

    connection.answer(5, 2);
    // 返事が無いまま1.5秒後に送り直すと、その分を添える
    clock += 1500;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const answers = sent.filter((data) => data.includes('"type":"answer"')).map((data) => JSON.parse(data));
    expect(answers[0]).toMatchObject({ round: 5, choice: 2, heldMs: 0, rttMs: 120 });
    expect(answers[1]).toMatchObject({ heldMs: 1500, rttMs: 120 });
    expect(answers[0]).not.toHaveProperty("pressedAt");
  });
});

describe("参加者の一覧の並べ替え", () => {
  const row = (no: number, rank: number, time: number): PlayerRow => ({
    no,
    nickname: `p${no}`,
    teamName: null,
    rank,
    score: 0,
    choices: [],
    times: [],
    time,
    marks: [],
    correct: 1,
    answered: 1,
  });

  it("順位の順で、同じ順位の中は回答時間の短い順", () => {
    const rows = [row(1, 1, 9000), row(2, 1, 4000), row(3, 3, 1000)];
    expect(selectRows(rows, "", "time").map((item) => item.no)).toEqual([2, 1, 3]);
    expect(selectRows(rows, "", "rank").map((item) => item.no)).toEqual([1, 2, 3]);
  });
});
