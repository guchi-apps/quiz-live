import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { QuizEvent } from "../src/server/quiz-event";
import type { ScreenState } from "../src/shared/protocol";
import { answer, countRows, run, setup, state, stubOf } from "./helpers";

/** `fn`の中で走ったSQLのうち、`pattern`に合うものの書き込み行数を合わせる */
function rowsWritten(eventId: string, fn: (instance: QuizEvent) => void, pattern: RegExp) {
  return runInDurableObject(stubOf(eventId), (instance, ctx) => {
    const spy = vi.spyOn(ctx.storage.sql, "exec");
    fn(instance);
    const total = spy.mock.calls.reduce((sum, [query], index) => {
      const result = spy.mock.results[index]!;
      return pattern.test(query) && result.type === "return" ? sum + result.value.rowsWritten : sum;
    }, 0);
    spy.mockRestore();
    return total;
  });
}

const openRound = async (eventId: string) => {
  await run(eventId, { type: "open", number: 1 });
  return (await state<ScreenState>(eventId, "screen")).question!.round;
};

describe("回答の記録の書き込み行数", () => {
  it("新しい大会では、回答1件の answers・answer_ids への書き込みが1行ずつになる", async () => {
    const participantId = await setup("rw-new");
    const round = await openRound("rw-new");
    const written = await rowsWritten(
      "rw-new",
      (instance) => void instance.answer(participantId, { answerId: "rw-answer-1", round, choice: 1 }),
      /INSERT OR REPLACE INTO (answers|answer_ids) /,
    );
    expect(written).toBe(2);
    expect(await countRows("rw-new", "answers")).toBe(1);
    expect(await countRows("rw-new", "answer_ids")).toBe(1);
  });

  it("元の定義のテーブルを持つ大会でも、記録・送り直し・削除ができる", async () => {
    const participantId = await setup("rw-legacy", { allowChange: true });
    await runInDurableObject(stubOf("rw-legacy"), (_instance, ctx) => {
      const { sql } = ctx.storage;
      for (const table of ["answers", "answer_ids"]) sql.exec(`DROP TABLE ${table}`);
      sql.exec(`CREATE TABLE answers (
        participant_id TEXT NOT NULL, question INTEGER NOT NULL, choice INTEGER NOT NULL,
        received_at INTEGER NOT NULL, PRIMARY KEY (participant_id, question))`);
      sql.exec(`CREATE TABLE answer_ids (
        participant_id TEXT NOT NULL, answer_id TEXT NOT NULL, question INTEGER NOT NULL,
        round INTEGER NOT NULL, choice INTEGER NOT NULL, PRIMARY KEY (participant_id, answer_id))`);
      new QuizEvent(ctx, env);
    });

    const round = await openRound("rw-legacy");
    const written = await rowsWritten(
      "rw-legacy",
      (instance) => void instance.answer(participantId, { answerId: "rw-answer-2", round, choice: 1 }),
      /INSERT OR REPLACE INTO (answers|answer_ids) /,
    );
    // 元の定義は、本体と主キーの索引で2行ずつ
    expect(written).toBe(4);
    expect((await answer("rw-legacy", participantId, "rw-answer-3", round, 3)).status).toBe("accepted");
    // 送り直しは、上書きせずに今の回答を返す
    expect(await answer("rw-legacy", participantId, "rw-answer-2", round, 1)).toMatchObject({
      status: "accepted",
      choice: 3,
    });
    expect(await countRows("rw-legacy", "answers")).toBe(1);
    expect(await countRows("rw-legacy", "answer_ids")).toBe(2);

    await run("rw-legacy", { type: "close" }, { type: "resetAnswers" });
    expect(await countRows("rw-legacy", "answers")).toBe(0);
    expect(await countRows("rw-legacy", "answer_ids")).toBe(0);
  });
});
