import { describe, expect, it } from "vitest";
import {
  percent,
  playerRows,
  playersKey,
  selectRows,
  totals,
} from "../src/client/admin/players-model";
import type { AdminState, PlayersResult } from "../src/shared/protocol";
import {
  ADMIN_KEY,
  answer,
  config,
  create,
  request,
  run,
  state,
  stubOf,
  upload,
} from "./helpers";

const get = (eventId: string, key?: string) =>
  request(`/api/events/${eventId}/players`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });

async function players(eventId: string): Promise<PlayersResult> {
  const response = await get(eventId, ADMIN_KEY);
  expect(response.status).toBe(200);
  return response.json();
}

async function join(eventId: string, nickname: string, teamCode: string | null = null) {
  return stubOf(eventId).addParticipant({ nickname, teamCode, recoveryHash: nickname });
}

/** 出題して、指定した人が答え、締め切る */
async function ask(eventId: string, number: number, answers: [string, number][]) {
  await run(eventId, { type: "open", number });
  const { round } = (await state(eventId, "screen")).question!;
  for (const [id, choice] of answers) {
    await answer(eventId, id, `answer-${number}-${id.slice(0, 8)}`, round, choice);
  }
  await run(eventId, { type: "close" });
}

describe("参加者の一覧のAPI", () => {
  it("司会のキーが無い・違う要求と、無い大会は断る", async () => {
    await create("pl-auth");
    expect((await get("pl-auth")).status).toBe(401);
    expect((await get("pl-auth", "wrong-key")).status).toBe(401);
    expect((await get("pl-none", ADMIN_KEY)).status).toBe(404);
  });

  it("その大会のアクセスキーでも読める", async () => {
    await create("pl-access");
    await stubOf("pl-access").setAccessKey("himitsu1");
    expect((await get("pl-access", "himitsu1")).status).toBe(200);
  });

  it("発表前は順位も回答も出さず、全員を登録順に返す。参加者IDは載せない", async () => {
    expect((await upload("pl-before", config())).status).toBe(200);
    const first = await join("pl-before", "たろう");
    await join("pl-before", "たろう");
    await ask("pl-before", 1, [[first, 3]]);

    const result = await players("pl-before");
    expect(result.questions).toEqual([]);
    expect(result.players).toEqual([
      { no: 1, nickname: "たろう", teamName: null, rank: null, score: 0, choices: [] },
      { no: 2, nickname: "たろう", teamName: null, rank: null, score: 0, choices: [] },
    ]);
    expect(JSON.stringify(result)).not.toContain(first);
  });

  it("発表済みの問題の回答だけを返し、順位は同点決勝まで反映する", async () => {
    expect(
      (
        await upload(
          "pl-ranked",
          config({
            mode: "team",
            teams: [
              { code: "red", name: "赤組", color: "#ff0000" },
              { code: "blue", name: "青組", color: "#0000ff" },
            ],
          }),
        )
      ).status,
    ).toBe(200);
    const a = await join("pl-ranked", "はなこ", "red");
    const b = await join("pl-ranked", "じろう", "blue");
    await ask("pl-ranked", 1, [
      [a, 3],
      [b, 3],
    ]);
    await run("pl-ranked", { type: "reveal" });
    // 2問目は締め切っただけで、発表していない。不正解なので、発表しても同点のまま
    await ask("pl-ranked", 2, [[a, 2]]);

    const tied = await players("pl-ranked");
    expect(tied.questions.map((question) => [question.number, question.answer])).toEqual([[1, 3]]);
    expect(tied.players.map(({ teamName, rank, choices }) => [teamName, rank, choices])).toEqual([
      ["赤組", 1, [3]],
      ["青組", 1, [3]],
    ]);

    await run("pl-ranked", { type: "reveal" }, { type: "openTiebreak" });
    const { tiebreak } = await state("pl-ranked", "screen");
    await request("/api/events/pl-ranked/answers", {
      method: "POST",
      body: JSON.stringify({
        participantId: b,
        answerId: "guess-answer-b",
        round: tiebreak!.round,
        value: 333,
      }),
    });
    const before = playersKey(await state<AdminState>("pl-ranked", "admin"));
    await run("pl-ranked", { type: "close" }, { type: "reveal" });

    // 同点決勝は発表済みの問題も人数も変えないが、順位が変わるので読み直す
    expect(playersKey(await state<AdminState>("pl-ranked", "admin"))).not.toBe(before);
    expect((await players("pl-ranked")).players.map((player) => player.rank)).toEqual([2, 1]);
  });
});

describe("参加者の一覧の数え方", () => {
  const result: PlayersResult = {
    ok: true,
    questions: [
      { number: 1, text: "1問目", choices: ["あ", "い"], answer: 1 },
      { number: 2, text: "2問目", choices: ["あ", "い"], answer: 2 },
    ],
    players: [
      { no: 1, nickname: "ＡＢＣ", teamName: "赤組", rank: 2, score: 1, choices: [1, 1] },
      { no: 2, nickname: "はなこ", teamName: "青組", rank: 1, score: 2, choices: [1, 2] },
      { no: 3, nickname: "見ているだけ", teamName: "赤組", rank: 3, score: 0, choices: [null, null] },
    ],
  };
  const rows = playerRows(result);

  it("正解率は回答した数、回答率は発表済みの数が分母", () => {
    expect(rows.map((row) => [row.marks, row.correct, row.answered])).toEqual([
      [["correct", "wrong"], 1, 2],
      [["correct", "correct"], 2, 2],
      [["none", "none"], 0, 0],
    ]);
    expect(percent(0, 0)).toBe("—");
    expect(totals(rows, 2)).toEqual({ correct: "75%", answered: "67%" });
    expect(totals([], 0)).toEqual({ correct: "—", answered: "—" });
  });

  it("名前とチーム名で絞り込み、並び替える", () => {
    const names = (...args: Parameters<typeof selectRows>) => selectRows(...args).map((row) => row.no);
    expect(names(rows, "", "rank")).toEqual([2, 1, 3]);
    expect(names(rows, "", "answered")).toEqual([3, 1, 2]);
    expect(names(rows, "", "joined")).toEqual([1, 2, 3]);
    expect(names(rows, " abc ", "rank")).toEqual([1]);
    expect(names(rows, "赤", "rank")).toEqual([1, 3]);
  });
});
