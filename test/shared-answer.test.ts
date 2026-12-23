import { describe, expect, it } from "vitest";
import type { AdminState, PlayerState, PlayersResult, ScreenState } from "../src/shared/protocol";
import {
  ADMIN_KEY,
  answer,
  config,
  countRows,
  request,
  run,
  socket,
  state,
  stubOf,
  upload,
} from "./helpers";

const teams = [
  { code: "red", name: "赤組", color: "#ff0000" },
  { code: "blue", name: "青組", color: "#0000ff" },
  { code: "green", name: "緑組", color: "#00ff00" },
];

/** 1チーム1回答の大会を作り、赤組2人・青組1人を登録する（緑組は誰もいない） */
async function sharedEvent(eventId: string, overrides: Record<string, unknown> = {}) {
  const body = config({ mode: "team", teams, teamScoring: "shared", ...overrides });
  expect((await upload(eventId, body)).status).toBe(200);
  const add = (nickname: string, teamCode: string) =>
    stubOf(eventId).addParticipant({ nickname, teamCode, recoveryHash: "hash" });
  const red1 = await add("あか1", "red");
  const red2 = await add("あか2", "red");
  const blue1 = await add("あお1", "blue");
  await run(eventId, { type: "open" });
  const round = (await state(eventId, "screen")).question!.round;
  return { red1, red2, blue1, round };
}

describe("1チーム1回答", () => {
  it("変更不可なら、チームの最初の1回だけが有効で、他の人にはalready", async () => {
    const { red1, red2, round } = await sharedEvent("shared-once");
    expect(await answer("shared-once", red1, "answer-0001", round, 1)).toMatchObject({
      status: "accepted",
      choice: 1,
    });
    expect(await answer("shared-once", red2, "answer-0002", round, 2)).toMatchObject({
      status: "already",
      choice: 1,
    });
    expect(await countRows("shared-once", "answers")).toBe(1);

    const mate = await state<PlayerState>("shared-once", "player", red2);
    expect(mate.sharedAnswer).toBe(true);
    expect(mate.me).toMatchObject({
      answer: 1,
      teamAnswer: { choice: 1, nickname: "あか1", mine: false },
    });
    const self = await state<PlayerState>("shared-once", "player", red1);
    expect(self.me?.teamAnswer).toEqual({ choice: 1, nickname: "あか1", mine: true });
  });

  it("変更可なら誰でも上書きでき、上書きされた人の送り直しにはチームの回答を返す", async () => {
    const { red1, red2, round } = await sharedEvent("shared-change", { allowChange: true });
    await answer("shared-change", red1, "answer-0001", round, 1);
    expect(await answer("shared-change", red2, "answer-0002", round, 2)).toMatchObject({
      status: "accepted",
      choice: 2,
    });
    // 返事を受け取れなかった1人目の送り直し
    expect(await answer("shared-change", red1, "answer-0001", round, 1)).toMatchObject({
      status: "accepted",
      choice: 2,
    });
    expect(await countRows("shared-change", "answers")).toBe(1);
    const mine = await state<PlayerState>("shared-change", "player", red1);
    expect(mine.me?.teamAnswer).toEqual({ choice: 2, nickname: "あか2", mine: false });
  });

  it("押すと同じチームの人にだけ状態が届く", async () => {
    const { red1, red2, blue1, round } = await sharedEvent("shared-push");
    const mate = await socket("shared-push", "player");
    mate.send({ type: "hello", participantId: red2 });
    await mate.nextState();
    const other = await socket("shared-push", "player");
    other.send({ type: "hello", participantId: blue1 });
    await other.nextState();

    await answer("shared-push", red1, "answer-0001", round, 3);
    const pushed = await mate.nextState<PlayerState>((next) => next.me?.teamAnswer !== null);
    expect(pushed.me?.teamAnswer).toEqual({ choice: 3, nickname: "あか1", mine: false });

    // 青組には配られない（次に届くのは締め切りの状態）
    await run("shared-push", { type: "close" });
    const next = await other.nextState<PlayerState>();
    expect(next.phase).toBe("closed");
    mate.close();
    other.close();
  });

  it("回答数・内訳はチームで数え、順位はチームだけ", async () => {
    const { red1, blue1, round } = await sharedEvent("shared-count");
    await answer("shared-count", red1, "answer-0001", round, 3);
    await answer("shared-count", blue1, "answer-0002", round, 1);

    const screen = await state<ScreenState>("shared-count", "screen");
    // 分母は参加者のいるチームの数（緑組は数えない）
    expect(screen).toMatchObject({ answeredCount: 2, answerTargets: 2, participantCount: 3 });

    await run("shared-count", { type: "close" }, { type: "reveal" });
    expect((await state<ScreenState>("shared-count", "screen")).reveal?.counts).toEqual([1, 0, 1, 0]);

    await run("shared-count", { type: "ranking" });
    const ranking = (await state<ScreenState>("shared-count", "screen")).ranking!;
    expect(ranking.entries).toEqual([]);
    expect(ranking.teams?.map((team) => [team.name, team.rank, team.score, team.members])).toEqual([
      ["赤組", 1, 1, 2],
      ["青組", 2, 0, 1],
      ["緑組", 2, 0, 0],
    ]);
    const admin = await state<AdminState>("shared-count", "admin");
    expect(admin.ties).toEqual([]);

    const me = (await state<PlayerState>("shared-count", "player", red1)).me!;
    expect(me.standing).toEqual({ rank: 1, total: 3, score: 1, correct: 1 });
  });

  it("CSVは回答の一覧を1チーム1行にし、個人の順位は出さない", async () => {
    const { red1, round } = await sharedEvent("shared-csv");
    await answer("shared-csv", red1, "answer-0001", round, 3);
    const csv = (kind: string) =>
      request(`/api/events/shared-csv/export?kind=${kind}`, {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      });

    const answers = await (await csv("answers")).text();
    // 回答時間は押した人の行（チームの回答）のもの。値は実行時間で変わるので形だけを確かめる
    expect(answers.replace(/\d+\.\d\d/g, "T")).toBe(
      "チーム,第1問（正解: う）,第2問（正解: 〇）,第1問 回答時間（秒）,第2問 回答時間（秒）,同点決勝の問題1（正解: 333）\r\n" +
        "赤組,う（あか1）,,T,,\r\n青組,,,,,\r\n緑組,,,,,\r\n",
    );
    expect((await csv("ranking")).status).toBe(409);

    // 司会用画面の「参加者」は、各人にチームの順位・得点・回答を出す
    await run("shared-csv", { type: "close" }, { type: "reveal" });
    const response = await request("/api/events/shared-csv/players", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    const players = await response.json<PlayersResult>();
    if (!players.ok) throw new Error("players");
    expect(players.players.map((p) => [p.nickname, p.rank, p.score, p.choices])).toEqual([
      ["あか1", 1, 1, [3]],
      ["あか2", 1, 1, [3]],
      ["あお1", 2, 0, [null]],
    ]);
    expect((await csv("teams")).status).toBe(200);
  });
});
