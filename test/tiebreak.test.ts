import { describe, expect, it } from "vitest";
import { confirmationFor, isAvailable, mainAction, tiePanel } from "../src/client/admin/model";
import type { AdminState, AnswerResult, PlayerState, ScreenState } from "../src/shared/protocol";
import {
  answer,
  command,
  countRows,
  elapse,
  request,
  run,
  state,
  stubOf,
  upload,
  config,
  ADMIN_KEY,
} from "./helpers";

async function guess(eventId: string, participantId: string, value: unknown, round: number, id: string) {
  const response = await request(`/api/events/${eventId}/answers`, {
    method: "POST",
    body: JSON.stringify({ participantId, answerId: `guess-answer-${id}`, round, value }),
  });
  return { status: response.status, body: (await response.json()) as AnswerResult };
}

/** 4人が参加し、1問目に3人が正解した状態（3人が1位で並ぶ） */
async function tied(eventId: string, overrides: Record<string, unknown> = {}) {
  expect(
    (
      await upload(
        eventId,
        config({
          tiebreakQuestions: [
            { q: "高さは？", answer: 333, unit: "m" },
            { q: "2問目の数値", answer: 10 },
          ],
          ...overrides,
        }),
      )
    ).status,
  ).toBe(200);
  const ids: string[] = [];
  for (const nickname of ["はなこ", "たろう", "さくら", "みお"]) {
    ids.push(
      await stubOf(eventId).addParticipant({ nickname, teamCode: null, recoveryHash: nickname }),
    );
  }
  await run(eventId, { type: "open" });
  const { round } = (await state(eventId, "screen")).question!;
  for (const [index, id] of ids.entries()) {
    await answer(eventId, id, `answer-${index}`, round, index < 3 ? 3 : 1);
  }
  await run(eventId, { type: "close" }, { type: "reveal" }, { type: "highlight" });
  return ids as [string, string, string, string];
}

/** 個人戦の「いまの同点」の並び（色は無い） */
const names = (...list: string[]) => list.map((name) => ({ name, color: null }));

const admin = (eventId: string) => state<AdminState>(eventId, "admin");
const rankOf = async (eventId: string) =>
  (await admin(eventId)).ranking.entries.map((entry) => [entry.nickname, entry.rank]);

describe("同点決勝の進行", () => {
  it("対象者だけが入力でき、締め切り後に近い順で順位が決まる", async () => {
    const [a, b, c, outsider] = await tied("tb-flow");
    expect((await admin("tb-flow")).ties).toEqual([
      { rank: 1, members: names("はなこ", "たろう", "さくら") },
    ]);

    await run("tb-flow", { type: "openTiebreak" });
    const screen = await state<ScreenState>("tb-flow", "screen");
    expect(screen).toMatchObject({
      phase: "question",
      question: null,
      tiebreak: { text: "高さは？", unit: "m", seconds: 30, groups: [{ rank: 1, count: 3 }] },
    });
    const { round } = screen.tiebreak!;
    expect((await state<PlayerState>("tb-flow", "player", a)).me?.tiebreak).toEqual({ value: null, by: null });
    expect((await state<PlayerState>("tb-flow", "player", outsider)).me?.tiebreak).toBeNull();

    expect((await guess("tb-flow", outsider, 333, round, "outsider")).body.status).toBe("ineligible");
    expect((await guess("tb-flow", a, 300, round, "a")).body).toMatchObject({
      status: "accepted",
      value: 300,
    });
    // 送り直しは同じ結果、別の回答は先着のまま
    expect((await guess("tb-flow", a, 300, round, "a")).body.status).toBe("accepted");
    expect((await guess("tb-flow", a, 333, round, "a2")).body).toMatchObject({
      status: "already",
      value: 300,
    });
    await guess("tb-flow", b, 330.5, round, "b");
    expect((await guess("tb-flow", c, "333", round, "c")).status).toBe(400);
    expect((await guess("tb-flow", c, 1e10, round, "c")).status).toBe(400);
    expect(await countRows("tb-flow", "answers")).toBe(4);

    // 正解は発表まで参加者とスクリーンへ送らない
    for (const role of ["screen", "player"] as const) {
      expect(JSON.stringify(await state("tb-flow", role, a))).not.toMatch(/333/);
    }
    expect((await admin("tb-flow")).answeredCount).toBe(2);

    // 猶予時間が終わると受け付けない
    await elapse("tb-flow", 60_000);
    expect((await guess("tb-flow", c, 333, round, "late")).body.status).toBe("closed");
    expect((await state("tb-flow", "screen")).phase).toBe("closed");
    // 同点決勝は選択肢ごとの人数が無いので「正解発表」のまま
    expect(mainAction(await admin("tb-flow"))?.label).toBe("結果の画面へ進む");

    await run("tb-flow", { type: "reveal" }, { type: "highlight" });
    const result = (await state<ScreenState>("tb-flow", "screen")).tiebreak!.result!;
    expect(result.answer).toBe(333);
    expect(result.groups[0]!.entries.map((e) => [e.nickname, e.rank, e.value])).toEqual([
      ["たろう", 1, 330.5],
      ["はなこ", 2, 300],
      ["さくら", 3, null],
    ]);
    expect((await state<PlayerState>("tb-flow", "player", b)).me?.standing?.rank).toBe(1);
    expect((await admin("tb-flow")).ties).toEqual([]);

    await run("tb-flow", { type: "ranking" });
    expect(await rankOf("tb-flow")).toEqual([
      ["たろう", 1],
      ["はなこ", 2],
      ["さくら", 3],
      ["みお", 4],
    ]);
  });

  it("差が同じなら同じ順位のまま。次の問題で残りを決める", async () => {
    const [a, b, c] = await tied("tb-same");
    await run("tb-same", { type: "openTiebreak" });
    let { round } = (await state("tb-same", "screen")).tiebreak!;
    await guess("tb-same", a, 332, round, "a");
    await guess("tb-same", b, 334, round, "b");
    await guess("tb-same", c, 1, round, "c");
    await run("tb-same", { type: "close" }, { type: "reveal" }, { type: "highlight" });
    expect((await admin("tb-same")).ties).toEqual([{ rank: 1, members: names("はなこ", "たろう") }]);

    await run("tb-same", { type: "openTiebreak" });
    const current = await admin("tb-same");
    expect(current.tiebreak).toMatchObject({ number: 2, groups: [{ rank: 1, count: 2 }] });
    round = current.tiebreak!.round;
    expect((await guess("tb-same", c, 10, round, "c2")).body.status).toBe("ineligible");
    await guess("tb-same", b, 10, round, "b2");
    await run("tb-same", { type: "close" }, { type: "reveal" }, { type: "highlight" });
    expect((await rankOf("tb-same")).slice(0, 3)).toEqual([
      ["たろう", 1],
      ["はなこ", 2],
      ["さくら", 3],
    ]);
    expect((await command("tb-same", { type: "openTiebreak" })).status).toBe(409);
  });

  it("得点が変わる操作をすると、同点決勝の結果を取り消す", async () => {
    const [a] = await tied("tb-discard");
    const decide = async () => {
      await run("tb-discard", { type: "openTiebreak", number: 1 });
      const { round } = (await state("tb-discard", "screen")).tiebreak!;
      await guess("tb-discard", a, 333, round, `a${round}`);
      await run("tb-discard", { type: "close" }, { type: "reveal" }, { type: "highlight" });
      expect((await admin("tb-discard")).tiebreakQuestions[0]?.revealed).toBe(true);
    };

    await decide();
    await run("tb-discard", { type: "open", number: 2 }, { type: "close" }, { type: "reveal" }, { type: "highlight" });
    expect((await admin("tb-discard")).tiebreakQuestions[0]?.revealed).toBe(false);
    expect((await admin("tb-discard")).ties[0]?.members).toHaveLength(3);

    // 発表済みの問題の出し直しでも取り消す
    await decide();
    await run("tb-discard", { type: "open", number: 1 });
    expect((await admin("tb-discard")).tiebreakQuestions[0]?.revealed).toBe(false);
  });

  it("前の数値予想問題を出し直すと、後に反映した結果も取り消す", async () => {
    const [a, b, c] = await tied("tb-redo");
    const play = async (number: number, values: [string, number][]) => {
      await run("tb-redo", { type: "openTiebreak", number });
      const { round } = (await state("tb-redo", "screen")).tiebreak!;
      for (const [id, value] of values) await guess("tb-redo", id, value, round, `${id}-${round}`);
      await run("tb-redo", { type: "close" }, { type: "reveal" }, { type: "highlight" });
    };
    const reflected = async () =>
      (await admin("tb-redo")).tiebreakQuestions.map((question) => question.revealed);

    // 問題1でa・bが残り、問題2で分ける
    await play(1, [[a, 332], [b, 334], [c, 1]]);
    await play(2, [[b, 10]]);
    expect(await reflected()).toEqual([true, true]);
    expect(
      confirmationFor({ type: "openTiebreak", number: 1 }, await admin("tb-redo"), 0)?.body,
    ).toContain("後に反映した");
    expect(
      confirmationFor({ type: "openTiebreak", number: 2 }, await admin("tb-redo"), 0)?.body,
    ).not.toContain("後に反映した");

    // 問題1を出し直すとb・cが残る。問題2は反映から外れる
    await play(1, [[a, 333], [b, 300], [c, 366]]);
    expect(await reflected()).toEqual([true, false]);
    expect((await admin("tb-redo")).ties).toEqual([{ rank: 2, members: names("たろう", "さくら") }]);

    // 問題2を出し直せば、残った同点を分けられる
    await play(2, [[c, 10]]);
    expect(await reflected()).toEqual([true, true]);
    expect((await rankOf("tb-redo")).slice(0, 3)).toEqual([
      ["はなこ", 1],
      ["さくら", 2],
      ["たろう", 3],
    ]);
  });

  it("締め切った問題の正解発表の前には出せない", async () => {
    await tied("tb-closed");
    await run("tb-closed", { type: "open", number: 2 }, { type: "close" });
    const closed = await admin("tb-closed");
    expect(isAvailable("openTiebreak", closed)).toBe(false);
    expect(tiePanel(closed)?.note).toContain("正解を発表すると");
    expect((await command("tb-closed", { type: "openTiebreak" })).status).toBe(409);
    expect((await admin("tb-closed")).question?.number).toBe(2);

    await run("tb-closed", { type: "reveal" }, { type: "highlight" });
    expect(isAvailable("openTiebreak", await admin("tb-closed"))).toBe(true);
    await run("tb-closed", { type: "openTiebreak" });
  });

  it("回答の一覧のCSVに予想値が入る", async () => {
    const [a] = await tied("tb-csv");
    await run("tb-csv", { type: "openTiebreak" });
    const { round } = (await state("tb-csv", "screen")).tiebreak!;
    await guess("tb-csv", a, -1.5, round, "a");

    const response = await request("/api/events/tb-csv/export?kind=answers", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    const lines = (await response.text()).split("\r\n");
    expect(lines[0]).toMatch(/,同点決勝の問題1（正解: 333 m）,同点決勝の問題2（正解: 10）$/);
    expect(lines[1]).toMatch(/^はなこ,.*,-1\.5,$/);
    expect(lines[2]).toMatch(/^たろう,.*,,$/);
  });

  it("設定が`none`か、同点が無ければ出せない", async () => {
    await tied("tb-none", { tiebreak: { type: "none" } });
    expect((await command("tb-none", { type: "openTiebreak" })).status).toBe(409);
    expect((await admin("tb-none")).ties).toEqual([]);

    expect((await upload("tb-early", config())).status).toBe(200);
    expect((await command("tb-early", { type: "openTiebreak" })).status).toBe(409);
  });

  it("リセットと大会データの削除で、予想値も消える", async () => {
    for (const [eventId, remove] of [
      ["tb-reset", () => run("tb-reset", { type: "resetAnswers" })],
      [
        "tb-delete",
        () =>
          request("/api/events/tb-delete/data", {
            method: "DELETE",
            headers: { Authorization: "Bearer test-admin-key" },
          }),
      ],
    ] as const) {
      const [a] = await tied(eventId);
      await run(eventId, { type: "openTiebreak" });
      const { round } = (await state(eventId, "screen")).tiebreak!;
      await guess(eventId, a, 1, round, "a");
      expect(await countRows(eventId, "tiebreak_answers")).toBe(1);
      await remove();
      expect(await countRows(eventId, "tiebreak_answers")).toBe(0);
      expect(await countRows(eventId, "tiebreak_answer_ids")).toBe(0);
      expect((await state(eventId, "screen")).tiebreak).toBeNull();
    }
  });
});
