import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isAdminKey } from "../src/server/auth";
import type { AdminState, PlayerState, ScreenState } from "../src/shared/protocol";
import {
  create,
  answer,
  command,
  config,
  countRows,
  elapse,
  request,
  run,
  setup,
  socket,
  state,
  stubOf,
  upload,
} from "./helpers";

const roundOf = async (eventId: string) =>
  (await state(eventId, "screen")).question!.round;

describe("進行の状態", () => {
  it("司会の操作で全状態を切り替えられる", async () => {
    await setup("flow");
    const phase = async () => (await state("flow", "screen")).phase;

    expect(await phase()).toBe("idle");
    for (const [type, expected] of [
      ["open", "question"],
      ["close", "closed"],
      ["reveal", "reveal"],
      ["ranking", "ranking"],
      ["idle", "idle"],
    ] as const) {
      await run("flow", { type });
      expect(await phase()).toBe(expected);
    }

    // 次の問題、指定した問題
    await run("flow", { type: "open" });
    expect((await state("flow", "screen")).question?.number).toBe(2);
    await run("flow", { type: "close" });
    expect((await command("flow", { type: "open" })).status).toBe(409);
    await run("flow", { type: "open", number: 1 });
    expect((await state("flow", "screen")).question?.number).toBe(1);
  });

  it("司会画面の小窓には状態を配るが、接続中のスクリーンには数えない", async () => {
    await setup("preview");
    const preview = await socket("preview", "screen", "&preview=1");
    await preview.nextState();
    const screens = async () => (await state<AdminState>("preview", "admin")).connections.screen;
    expect(await screens()).toBe(0);

    const projector = await socket("preview", "screen");
    await projector.nextState();
    expect(await screens()).toBe(1);

    await run("preview", { type: "open" });
    await preview.nextState<ScreenState>((next) => next.phase === "question");
    preview.close();
    projector.close();
  });

  it("順番を飛ばす操作は断る", async () => {
    await create("flow-error");
    expect((await command("flow-error", { type: "open" })).status).toBe(409);
    await setup("flow-error");
    expect((await command("flow-error", { type: "reveal" })).status).toBe(409);
    await run("flow-error", { type: "open" });
    for (const body of [{ type: "open" }, { type: "reveal" }, { type: "ranking" }] as const) {
      expect((await command("flow-error", body)).status).toBe(409);
    }
    expect((await command("flow-error", { type: "open", number: 9 })).status).toBe(409);
  });

  it("正解はrevealになるまで参加者とスクリーンへ送らない", async () => {
    const participantId = await setup("secret");
    await run("secret", { type: "open" });

    const publicStates = async () => [
      await state<PlayerState>("secret", "player", participantId),
      await state<ScreenState>("secret", "screen"),
    ];
    const assertHidden = async () => {
      for (const item of await publicStates()) {
        expect(item.reveal).toBeNull();
        expect(JSON.stringify(item)).not.toMatch(/ヒミツの解説|"answer":3|"current"|333/);
      }
    };

    await assertHidden();
    // 解説の場所を空けるために、出題中は有無だけが届く
    expect((await state<ScreenState>("secret", "screen")).question?.hasNote).toBe(true);
    await run("secret", { type: "close" });
    await assertHidden();
    expect((await state<AdminState>("secret", "admin")).current?.answer).toBe(3);

    await run("secret", { type: "reveal" }, { type: "highlight" });
    for (const item of await publicStates()) {
      expect(item.reveal).toMatchObject({ answer: 3, note: "ヒミツの解説", counts: [0, 0, 0, 0] });
    }
  });
});

describe("猶予時間と自動の締め切り", () => {
  it("猶予時間内の回答は受け付け、それより後はclosed", async () => {
    const participantId = await setup("grace");
    const late = await stubOf("grace").addParticipant({
      nickname: "はなこ",
      teamCode: null,
      recoveryHash: "hash",
    });
    await run("grace", { type: "open" });
    const round = await roundOf("grace");

    // 制限時間10秒は過ぎ、猶予時間10秒のうち
    await elapse("grace", 18_000);
    const during = (await state("grace", "screen")).question!;
    expect(during.remainingMs).toBe(0);
    expect(during.graceRemainingMs).toBeGreaterThan(0);
    expect(await answer("grace", participantId, "answer-0001", round, 2)).toMatchObject({
      status: "accepted",
    });

    await elapse("grace", 3_000);
    expect(await answer("grace", late, "answer-0002", round, 2)).toMatchObject({
      status: "closed",
      choice: null,
    });
    expect((await state("grace", "screen")).phase).toBe("closed");
  });

  it("猶予時間が終わるとアラームで締め切って配る", async () => {
    await setup("alarm");
    const screen = await socket("alarm", "screen");
    await run("alarm", { type: "open" });
    await screen.nextState((s) => s.phase === "question");

    await elapse("alarm", 25_000);
    expect(await runDurableObjectAlarm(stubOf("alarm"))).toBe(true);
    await screen.nextState((s) => s.phase === "closed");
    screen.close();
  });

  it("締め切り直後の操作が失敗しても、締め切りは配る", async () => {
    await setup("expired-fail");
    const screen = await socket("expired-fail", "screen");
    await run("expired-fail", { type: "open" });
    await screen.nextState((s) => s.phase === "question");

    await elapse("expired-fail", 25_000);
    expect((await command("expired-fail", { type: "open", number: 9 })).status).toBe(409);
    await screen.nextState((s) => s.phase === "closed");
    screen.close();
  });
});

describe("回答の受付", () => {
  it("同じIDの送り直しは1回分。変更不可なら最初の回答が残る", async () => {
    const participantId = await setup("once");
    await run("once", { type: "open" });
    const round = await roundOf("once");
    const send = (answerId: string, choice: number) =>
      answer("once", participantId, answerId, round, choice);

    expect(await send("answer-0001", 1)).toMatchObject({ status: "accepted", choice: 1 });
    expect(await send("answer-0001", 1)).toMatchObject({ status: "accepted", choice: 1 });
    expect(await send("answer-0002", 2)).toMatchObject({ status: "already", choice: 1 });
    expect(await countRows("once", "answers")).toBe(1);

    // 返事だけが届かず、締め切り後に送り直した場合
    await run("once", { type: "close" });
    expect(await send("answer-0001", 1)).toMatchObject({ status: "accepted", choice: 1 });
    expect(await send("answer-0003", 2)).toMatchObject({ status: "closed", choice: 1 });
  });

  it("変更可なら最後の回答が残り、古い送り直しでは戻らない", async () => {
    const participantId = await setup("change", { allowChange: true });
    await run("change", { type: "open" });
    const round = await roundOf("change");
    const send = (answerId: string, choice: number) =>
      answer("change", participantId, answerId, round, choice);

    await send("answer-0001", 1);
    expect(await send("answer-0002", 2)).toMatchObject({ status: "accepted", choice: 2 });
    expect(await send("answer-0001", 1)).toMatchObject({ status: "accepted", choice: 2 });
    const mine = await state<PlayerState>("change", "player", participantId);
    expect(mine.me?.answer).toBe(2);
  });

  it("無効な参加者はunknown、無い選択肢は400", async () => {
    const participantId = await setup("invalid");
    await run("invalid", { type: "open", number: 2 });
    const round = await roundOf("invalid");

    expect(await answer("invalid", "nobody", "answer-0001", round, 1)).toMatchObject({
      status: "unknown",
    });
    const response = await request("/api/events/invalid/answers", {
      method: "POST",
      body: JSON.stringify({ participantId, answerId: "answer-0002", round, choice: 3 }),
    });
    expect(response.status).toBe(400);
  });

  it("出し直しやリセットの前の回答は受け付けない", async () => {
    const participantId = await setup("redo");
    await run("redo", { type: "open" });
    const first = await roundOf("redo");
    await answer("redo", participantId, "answer-0001", first, 1);

    await run("redo", { type: "close" }, { type: "open", number: 1 });
    expect(await countRows("redo", "answers")).toBe(0);
    expect(await answer("redo", participantId, "answer-0001", first, 1)).toMatchObject({
      status: "closed",
    });

    await run("redo", { type: "resetAnswers" }, { type: "open" });
    expect(await roundOf("redo")).toBeGreaterThan(first + 1);
    expect((await state("redo", "screen")).participantCount).toBe(1);

    await run("redo", { type: "resetAll" });
    expect(await state<PlayerState>("redo", "player", participantId)).toMatchObject({
      configured: true,
      participantCount: 0,
      me: null,
    });
  });
});

describe("設定の読み込みと管理者キー", () => {
  it("管理者キーがなければ使えない", async () => {
    await create("auth");
    const headers = { Authorization: "Bearer wrong" };
    for (const [path, method] of [
      ["config", "PUT"],
      ["commands", "POST"],
      ["state?role=admin", "GET"],
    ] as const) {
      expect((await request(`/api/events/auth/${path}`, { method })).status).toBe(401);
      expect((await request(`/api/events/auth/${path}`, { method, headers })).status).toBe(401);
    }
  });

  it("管理者キーが未設定・空の環境では誰も通さない", async () => {
    // プレビューには管理者キーが無い
    for (const env of [{}, { ADMIN_KEY: "" }]) {
      for (const key of ["", "undefined", undefined]) {
        expect(await isAdminKey(env, key)).toBe(false);
      }
    }
  });

  it("形式の誤りをまとめて返す", async () => {
    const response = await upload(
      "broken",
      config({
        allowChanges: true,
        questions: [{ q: "多すぎる", choices: ["1", "2", "3", "4", "5"], answer: 9 }],
        tiebreakQuestions: [{ q: "数値ではない", answer: "333" }],
      }),
    );
    expect(response.status).toBe(400);
    const { details } = (await response.json()) as { details: string[] };
    expect(details.join("\n")).toMatch(/allowChanges/);
    expect(details.join("\n")).toMatch(/questions\[1\]\.choices/);
    expect(details.join("\n")).toMatch(/questions\[1\]\.answer/);
    expect(details.join("\n")).toMatch(/tiebreakQuestions\[1\]\.answer/);
  });

  it("出題中や、回答が残っているあいだは差し替えられない", async () => {
    const participantId = await setup("replace");
    await run("replace", { type: "open" });
    expect((await upload("replace", config())).status).toBe(409);
    await answer("replace", participantId, "answer-0001", await roundOf("replace"), 1);
    await run("replace", { type: "idle" });
    expect((await upload("replace", config())).status).toBe(409);
    await run("replace", { type: "resetAnswers" });
    expect((await upload("replace", config({ title: "差し替え後" }))).status).toBe(200);
    expect((await state("replace", "screen")).title).toBe("差し替え後");
  });
});
