import { describe, expect, it } from "vitest";
import type { AdminState, PlayerState, ScreenState } from "../src/shared/protocol";
import { correctRate, mainAction, nextScreen } from "../src/client/admin/model";
import { answer, request, run, setup, state, stubOf } from "./helpers";

const choices = ["イルカ", "ペンギン", "コウモリ", "サメ"];
const multi = { q: "哺乳類はどれ？", choices, type: "multi", answer: [1, 3], points: 2, note: "ヒミツの解説" };
const order = { q: "面積が大きい順", choices: ["長野県", "北海道", "福島県", "岩手県"], type: "order", answer: [2, 4, 3, 1], points: 3 };

async function join(eventId: string, nickname: string) {
  return stubOf(eventId).addParticipant({ nickname, teamCode: null, recoveryHash: "hash" });
}

const roundOf = async (eventId: string) => (await state<ScreenState>(eventId, "screen")).question!.round;

describe("複数選択の問題", () => {
  it("押した順によらず同じ組み合わせとして記録し、数の合わない回答は断る", async () => {
    const first = await setup("multi-accept", { questions: [multi] });
    await run("multi-accept", { type: "open" });
    const round = await roundOf("multi-accept");
    expect(await answer("multi-accept", first, "answer-0001", round, 31)).toMatchObject({ status: "accepted", choice: 13 });

    const second = await join("multi-accept", "はなこ");
    for (const [index, choice] of [1, 123, 11, 15].entries()) {
      const response = await request("/api/events/multi-accept/answers", {
        method: "POST",
        body: JSON.stringify({ participantId: second, answerId: `answer-01${index}0`, round, choice }),
      });
      expect(response.status).toBe(400);
    }
  });

  it("正解発表で、選んだ人数・組み合わせごとの人数・全部正解の人数を出し、完全一致だけを採点する", async () => {
    const first = await setup("multi-reveal", { questions: [multi] });
    const second = await join("multi-reveal", "はなこ");
    const third = await join("multi-reveal", "じろう");
    await run("multi-reveal", { type: "open" });
    const round = await roundOf("multi-reveal");
    await answer("multi-reveal", first, "answer-0001", round, 13);
    await answer("multi-reveal", second, "answer-0002", round, 12);
    await answer("multi-reveal", third, "answer-0003", round, 31);

    // 締め切るまでは、正解も組み合わせも配らない
    await run("multi-reveal", { type: "close" });
    const closed = await state<ScreenState>("multi-reveal", "screen");
    expect(closed.reveal).toBeNull();
    expect(closed.question?.pick).toEqual({ kind: "multi", count: 2 });

    await run("multi-reveal", { type: "reveal" }, { type: "highlight" });
    const screen = await state<ScreenState>("multi-reveal", "screen");
    expect(screen.reveal).toMatchObject({
      answer: 13,
      counts: [3, 1, 2, 0],
      exact: 2,
      combos: [
        { code: 13, count: 2 },
        { code: 12, count: 1 },
      ],
    });

    const admin = await state<AdminState>("multi-reveal", "admin");
    expect(admin.current).toMatchObject({ answer: 13, exact: 2 });

    // 部分点は無い
    const scores = await Promise.all(
      [first, second, third].map(async (id) => (await state<PlayerState>("multi-reveal", "player", id)).me?.standing?.score),
    );
    expect(scores).toEqual([2, 0, 2]);
  });

  it("数を伏せた問題は、参加者に数を送らず、1つ以上なら受け付ける", async () => {
    const first = await setup("multi-hidden", { questions: [{ ...multi, hideCount: true }] });
    await run("multi-hidden", { type: "open" });
    const player = await state<PlayerState>("multi-hidden", "player", first);
    expect(player.question?.pick).toEqual({ kind: "multi", count: null });
    expect(JSON.stringify(player)).not.toMatch(/"answer":13/);
    expect(await answer("multi-hidden", first, "answer-0001", player.question!.round, 4)).toMatchObject({ status: "accepted", choice: 4 });
  });
});

describe("順番選択の問題", () => {
  it("全部を並べた回答だけを受け付ける", async () => {
    const first = await setup("order-accept", { questions: [order] });
    await run("order-accept", { type: "open" });
    const round = await roundOf("order-accept");
    const response = await request("/api/events/order-accept/answers", {
      method: "POST",
      body: JSON.stringify({ participantId: first, answerId: "answer-0001", round, choice: 243 }),
    });
    expect(response.status).toBe(400);
    expect(await answer("order-accept", first, "answer-0002", round, 2413)).toMatchObject({ status: "accepted", choice: 2413 });
  });

  it("正解は司会の操作で1つずつ出し、最後の2つは同時に出す。参加者の正誤は全部出してから", async () => {
    const first = await setup("order-steps", { questions: [order] });
    const second = await join("order-steps", "はなこ");
    await run("order-steps", { type: "open" });
    const round = await roundOf("order-steps");
    await answer("order-steps", first, "answer-0001", round, 2431);
    await answer("order-steps", second, "answer-0002", round, 2413);
    await run("order-steps", { type: "close" });
    const label = async () => mainAction(await state<AdminState>("order-steps", "admin"))?.label;
    expect(await label()).toBe("回答人数を確認");
    await run("order-steps", { type: "reveal" });
    // 司会のボタンは段階ごとに変わる。小窓（次の画面）も次の段階を映す
    const admin = await state<AdminState>("order-steps", "admin");
    expect(mainAction(admin)).toMatchObject({ label: "1番目を出す", sub: "北海道をスクリーンに出します" });
    const preview = nextScreen(admin, null);
    expect("screen" in preview && preview.screen.reveal).toMatchObject({ shown: 1, highlightInMs: null });
    expect(correctRate(admin)).toEqual({ percent: 50, count: 1 });

    // 人数だけ。正解はまだ出さない（自動で強調する大会でも）
    let screen = await state<ScreenState>("order-steps", "screen");
    expect(screen.reveal).toMatchObject({ answer: 0, shown: 0, highlightInMs: null, counts: [0, 0, 0, 0] });
    // スクリーン役は認証なしでつなげるので、出していない位置の正解と正解の人数は送らない
    expect(screen.reveal?.exact).toBeUndefined();
    let player = await state<PlayerState>("order-steps", "player", first);
    expect(player.reveal).toMatchObject({ shown: 0, highlightInMs: null });
    expect(player.reveal?.answer).toBe(0);
    expect(player.me?.standing ?? null).toBeNull();

    // 1番目
    await run("order-steps", { type: "highlight" });
    screen = await state<ScreenState>("order-steps", "screen");
    expect(screen.reveal).toMatchObject({ answer: 2, shown: 1, highlightInMs: null, counts: [0, 2, 0, 0] });
    player = await state<PlayerState>("order-steps", "player", first);
    expect(player.reveal).toMatchObject({ answer: 2, shown: 1, highlightInMs: null });
    expect(player.reveal?.counts).toEqual([0, 2, 0, 0]);

    // 2番目
    expect(await label()).toBe("2番目を出す");
    const second2 = mainAction(await state<AdminState>("order-steps", "admin"))!.command;
    expect(second2).toEqual({ type: "highlight", shown: 1 });
    await run("order-steps", second2);
    // 同じ画面を見て送った2回目（2台の司会・押し直し）は、次の段階へ進めない
    await run("order-steps", second2);
    expect(await label()).toBe("残り2つを出す");
    player = await state<PlayerState>("order-steps", "player", first);
    expect(player.reveal).toMatchObject({ answer: 24, shown: 2 });

    // 残り2つ。ここで正解を強調し、採点を出す
    await run("order-steps", { type: "highlight" });
    screen = await state<ScreenState>("order-steps", "screen");
    expect(screen.reveal).toMatchObject({ answer: 2431, shown: 4, counts: [1, 2, 1, 2], exact: 1 });
    // 人数を出してすぐに押したときは、人数の表示が終わるまで待ってから強調する（1択の問題と同じ）
    expect(screen.reveal?.highlightInMs).not.toBeNull();
    player = await state<PlayerState>("order-steps", "player", first);
    expect(player.reveal).toMatchObject({ answer: 2431, shown: 4 });
    expect(player.me?.standing?.score).toBe(3);
    expect((await state<PlayerState>("order-steps", "player", second)).me?.standing?.score).toBe(0);

    // 全部出した後に押し直しても何も変わらない（1択の問題の「正解を出す」と同じ）
    await run("order-steps", { type: "highlight" });
    expect((await state<ScreenState>("order-steps", "screen")).reveal).toMatchObject({ shown: 4 });
  });
});
