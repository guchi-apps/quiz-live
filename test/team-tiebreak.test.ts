import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AdminState, AnswerResult, PlayerState, ScreenState } from "../src/shared/protocol";
import { ADMIN_KEY, answer, config, countRows, request, run, socket, state, stubOf, upload } from "./helpers";

const teams = [
  { code: "red", name: "赤組", color: "#ff0000" },
  { code: "blue", name: "青組", color: "#0000ff" },
  { code: "green", name: "緑組", color: "#00ff00" },
];

async function guess(eventId: string, participantId: string, value: number, round: number, id: string) {
  const response = await request(`/api/events/${eventId}/answers`, {
    method: "POST",
    body: JSON.stringify({ participantId, answerId: `guess-answer-${id}`, round, value }),
  });
  return (await response.json()) as AnswerResult;
}

/**
 * 赤組2人・青組1人・緑組1人。1問目に赤組と青組の全員が正解し、緑組は不正解
 * （平均・1チーム1回答では赤組と青組が1位で並ぶ）
 */
async function tiedTeams(eventId: string, overrides: Record<string, unknown> = {}) {
  const body = config({ mode: "team", teams, ...overrides });
  expect((await upload(eventId, body)).status).toBe(200);
  const add = (nickname: string, teamCode: string) =>
    stubOf(eventId).addParticipant({ nickname, teamCode, recoveryHash: "hash" });
  const red1 = await add("あか1", "red");
  const red2 = await add("あか2", "red");
  const blue1 = await add("あお1", "blue");
  const green1 = await add("みど1", "green");
  await run(eventId, { type: "open" });
  const { round } = (await state(eventId, "screen")).question!;
  const shared = overrides.teamScoring === "shared";
  // 1チーム1回答では、チームの回答は1つだけ（赤組はあか1が答える）
  for (const [index, id] of (shared ? [red1, blue1, green1] : [red1, red2, blue1, green1]).entries()) {
    await answer(eventId, id, `answer-${index}`, round, id === green1 ? 1 : 3);
  }
  await run(eventId, { type: "close" }, { type: "reveal" });
  return { red1, red2, blue1, green1 };
}

const admin = (eventId: string) => state<AdminState>(eventId, "admin");

async function openTiebreak(eventId: string) {
  await run(eventId, { type: "openTiebreak" });
  return (await state<ScreenState>(eventId, "screen")).tiebreak!.round;
}

describe("チームの同点決勝", () => {
  it("同点のチームだけが答え、予想はチームで1つ。結果はチームの順位に反映する", async () => {
    const { red1, red2, blue1, green1 } = await tiedTeams("ttb-flow");
    const before = await admin("ttb-flow");
    expect(before.ties).toEqual([
      {
        rank: 1,
        members: [
          { name: "赤組", color: "#ff0000" },
          { name: "青組", color: "#0000ff" },
        ],
      },
    ]);

    const round = await openTiebreak("ttb-flow");
    const screen = await state<ScreenState>("ttb-flow", "screen");
    expect(screen.tiebreak?.groups).toEqual([{ rank: 1, count: 2 }]);

    expect((await state<PlayerState>("ttb-flow", "player", red2)).me?.tiebreak).toEqual({ value: null, by: null });
    expect((await state<PlayerState>("ttb-flow", "player", green1)).me?.tiebreak).toBeNull();
    expect((await guess("ttb-flow", green1, 333, round, "g")).status).toBe("ineligible");

    expect(await guess("ttb-flow", red1, 350, round, "r1")).toMatchObject({ status: "accepted", value: 350 });
    // 変更不可の大会では、同じチームの別の人はalready（チームの予想を返す）
    expect(await guess("ttb-flow", red2, 333, round, "r2")).toMatchObject({ status: "already", value: 350 });
    expect((await state<PlayerState>("ttb-flow", "player", red2)).me?.tiebreak).toEqual({
      value: 350,
      by: { nickname: "あか1", mine: false },
    });
    await guess("ttb-flow", blue1, 330, round, "b1");
    expect(await countRows("ttb-flow", "tiebreak_answers")).toBe(2);
    // 回答数はチームの数で数える
    expect((await admin("ttb-flow")).answeredCount).toBe(2);
    expect((await admin("ttb-flow")).tiebreakGuesses).toEqual([
      { rank: 1, nickname: "赤組", color: "#ff0000", by: "あか1", value: 350 },
      { rank: 1, nickname: "青組", color: "#0000ff", by: "あお1", value: 330 },
    ]);

    await run("ttb-flow", { type: "close" }, { type: "reveal" });
    const result = (await state<ScreenState>("ttb-flow", "screen")).tiebreak!.result!;
    expect(result.groups).toEqual([
      {
        rank: 1,
        count: 2,
        entries: [
          { rank: 1, nickname: "青組", color: "#0000ff", by: "あお1", value: 330 },
          { rank: 2, nickname: "赤組", color: "#ff0000", by: "あか1", value: 350 },
        ],
      },
    ]);
    const after = await admin("ttb-flow");
    expect(after.ties).toEqual([]);
    expect(after.ranking.teams?.map((team) => [team.name, team.rank])).toEqual([
      ["青組", 1],
      ["赤組", 2],
      ["緑組", 3],
    ]);
    // 個人の順位の同点は分けない
    expect(after.ranking.entries.map((entry) => entry.rank)).toEqual([1, 1, 1, 4]);

    // 予想値は送った人の行に入る
    const csv = await (
      await request("/api/events/ttb-flow/export?kind=answers", {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).text();
    // 回答時間は実行時間で変わるので、置き換えてから確かめる
    const rows = csv.replace(/\d+\.\d\d/g, "T");
    expect(rows).toContain("あか1,赤組,う,,T,,350\r\n");
    expect(rows).toContain("あか2,赤組,う,,T,,\r\n");
  });

  it("変更可なら同じチームの誰でも上書きでき、上書きされた人の送り直しにはチームの予想を返す", async () => {
    const { red1, red2 } = await tiedTeams("ttb-change", { allowChange: true });
    const round = await openTiebreak("ttb-change");
    await guess("ttb-change", red1, 350, round, "r1");
    expect(await guess("ttb-change", red2, 340, round, "r2")).toMatchObject({ status: "accepted", value: 340 });
    // 返事を受け取れなかった1人目の送り直し
    expect(await guess("ttb-change", red1, 350, round, "r1")).toMatchObject({ status: "accepted", value: 340 });
    expect((await state<PlayerState>("ttb-change", "player", red1)).me?.tiebreak).toEqual({
      value: 340,
      by: { nickname: "あか2", mine: false },
    });
    expect((await admin("ttb-change")).answeredCount).toBe(1);
  });

  it("送ると同じチームの人にだけ状態が届く", async () => {
    const { red1, red2 } = await tiedTeams("ttb-push");
    const round = await openTiebreak("ttb-push");
    const mate = await socket("ttb-push", "player");
    mate.send({ type: "hello", participantId: red2 });
    await mate.nextState();
    await guess("ttb-push", red1, 350, round, "r1");
    const pushed = await mate.nextState<PlayerState>((next) => next.me?.tiebreak?.value !== null);
    expect(pushed.me?.tiebreak).toEqual({ value: 350, by: { nickname: "あか1", mine: false } });
    mate.close();
  });

  it("1チーム1回答でも、チームの同点を分ける", async () => {
    const { red2, blue1 } = await tiedTeams("ttb-shared", { teamScoring: "shared" });
    expect((await admin("ttb-shared")).ties.map((tie) => tie.members.map((m) => m.name))).toEqual([
      ["赤組", "青組"],
    ]);
    const round = await openTiebreak("ttb-shared");
    // 通常の問題を押していない人も、チームの一員として送れる
    await guess("ttb-shared", red2, 333, round, "r2");
    await guess("ttb-shared", blue1, 300, round, "b1");
    await run("ttb-shared", { type: "close" }, { type: "reveal" }, { type: "ranking" });
    const ranking = (await state<ScreenState>("ttb-shared", "screen")).ranking!;
    expect(ranking.teams?.map((team) => [team.name, team.rank])).toEqual([
      ["赤組", 1],
      ["青組", 2],
      ["緑組", 3],
    ]);
  });
});

describe("以前の版で保存した進行", () => {
  it("同点の組の旧名（participantIds）でも同点決勝を続けられ、保存は両方の名前で書く", async () => {
    const { red1 } = await tiedTeams("ttb-legacy");
    await run("ttb-legacy", { type: "openTiebreak" });
    // 以前の版の形に書き換える
    await runInDurableObject(stubOf("ttb-legacy"), (_instance, ctx) => {
      const saved = ctx.storage.kv.get<{ tiebreak: { groups: { rank: number; ids?: string[]; participantIds?: string[] }[] } }>("progress")!;
      for (const group of saved.tiebreak.groups) {
        group.participantIds = group.ids;
        delete group.ids;
      }
      ctx.storage.kv.put("progress", saved);
    });
    const round = (await state<ScreenState>("ttb-legacy", "screen")).tiebreak!.round;
    expect((await guess("ttb-legacy", red1, 350, round, "r1")).status).toBe("accepted");
    const saved = await runInDurableObject(stubOf("ttb-legacy"), (_instance, ctx) =>
      ctx.storage.kv.get<{ tiebreak: { groups: object[] } }>("progress")!.tiebreak.groups,
    );
    expect(saved).toEqual([{ rank: 1, ids: ["red", "blue"], participantIds: ["red", "blue"] }]);
  });
});
