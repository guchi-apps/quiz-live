import { describe, expect, it } from "vitest";
import { choiceSymbols } from "../src/client/common/choices";
import {
  answerView,
  receiptFromState,
  screenOf,
  verdict,
  type Receipt,
} from "../src/client/player/model";
import type { PlayerState } from "../src/shared/protocol";
import { config, state, upload } from "./helpers";

function playerState(overrides: Partial<PlayerState> = {}, answer: number | null = null) {
  return {
    role: "player",
    phase: "question",
    configured: true,
    title: "テスト大会",
    mode: "individual",
    participantCount: 1,
    question: {
      round: 5,
      number: 1,
      total: 2,
      text: "1問目",
      choices: ["あ", "い", "う", "え"],
      points: 1,
      seconds: 15,
      allowChange: false,
      remainingMs: 10_000,
      graceRemainingMs: 10_000,
    },
    reveal: null,
    ranking: null,
    me: { nickname: "たろう", team: null, answer, standing: null },
    teams: [],
    ...overrides,
  } satisfies PlayerState;
}

const pending = { answerId: "a", round: 5, choice: 2 };

describe("回答の表示", () => {
  it("押すと送信待ちになり、返事が届くと送信済みになる", () => {
    const current = playerState();
    expect(answerView(current, null, null, 9000)).toEqual({
      choice: null,
      delivery: "none",
      canAnswer: true,
    });
    expect(answerView(current, pending, null, 9000)).toEqual({
      choice: 2,
      delivery: "sending",
      canAnswer: false,
    });
    const receipt: Receipt = { round: 5, status: "accepted", choice: 2 };
    expect(answerView(current, null, receipt, 9000)).toEqual({
      choice: 2,
      delivery: "sent",
      canAnswer: false,
    });
  });

  it("別の端末の回答が先に記録されていれば、記録されたほうを出す", () => {
    const receipt: Receipt = { round: 5, status: "already", choice: 3 };
    expect(answerView(playerState(), null, receipt, 9000)).toMatchObject({
      choice: 3,
      delivery: "sent",
    });
  });

  it("締め切り後に届いた回答は、送信済みにしない", () => {
    const closed = playerState({ phase: "closed" });
    const receipt: Receipt = { round: 5, status: "closed", choice: null };
    expect(answerView(closed, null, receipt, 0)).toEqual({
      choice: null,
      delivery: "late",
      canAnswer: false,
    });
  });

  it("制限時間が0になったら押せない", () => {
    expect(answerView(playerState(), null, null, 0).canAnswer).toBe(false);
  });

  it("変更できる大会では、返事待ちや送信済みでも押せる", () => {
    const current = playerState({}, 1);
    current.question!.allowChange = true;
    expect(answerView(current, pending, null, 9000)).toMatchObject({ choice: 2, canAnswer: true });
    expect(answerView(current, null, null, 9000)).toMatchObject({ choice: 1, canAnswer: true });
  });

  it("前の問題の返事待ちや返事は使わない", () => {
    const receipt: Receipt = { round: 4, status: "accepted", choice: 1 };
    expect(answerView(playerState(), { ...pending, round: 4 }, receipt, 9000)).toEqual({
      choice: null,
      delivery: "none",
      canAnswer: true,
    });
  });

  it("状態に回答が載っていれば、返事より新しいものとして扱う", () => {
    const receipt: Receipt = { round: 5, status: "accepted", choice: 1 };
    expect(receiptFromState(playerState({}, 4), receipt)).toMatchObject({ choice: 4 });
    expect(receiptFromState(playerState(), receipt)).toBe(receipt);
  });
});

describe("画面の切り替え", () => {
  const input = {
    state: playerState({ phase: "idle", question: null }),
    hasIdentity: true,
    teamCode: null,
    recovering: false,
    showingCode: false,
  };
  const name = (overrides: Partial<Parameters<typeof screenOf>[0]>) =>
    screenOf({ ...input, ...overrides }).name;

  it("進行の状態に合わせる", () => {
    expect(name({})).toBe("idle");
    expect(name({ state: playerState() })).toBe("question");
    expect(name({ state: playerState({ phase: "closed" }) })).toBe("question");
    const revealed = playerState({
      phase: "reveal",
      reveal: { answer: 1, counts: [0], note: null, highlightInMs: 0 },
    });
    expect(name({ state: revealed })).toBe("reveal");
    // スクリーンが正解を出すまでは、締め切りの画面のまま
    expect(name({ state: revealed, holdingReveal: true })).toBe("question");
    expect(name({ state: playerState({ phase: "ranking", question: null }) })).toBe("ranking");
  });

  it("未登録は登録画面。チーム戦はURLのチームが正しいときだけ", () => {
    const team = playerState({
      mode: "team",
      me: null,
      teams: [{ code: "red", name: "赤", color: "#ff0000" }],
    });
    const joining = { hasIdentity: false, state: team };
    expect(name({ ...joining, teamCode: "red" })).toBe("register");
    expect(name({ ...joining, teamCode: null })).toBe("message");
    expect(name({ ...joining, teamCode: "blue" })).toBe("message");
    expect(name({ ...joining, recovering: true })).toBe("recover");
  });

  it("接続前と、保存した参加者の確認中は待たせる", () => {
    expect(name({ state: null })).toBe("message");
    expect(name({ state: playerState({ me: null }) })).toBe("message");
    expect(name({ state: null, showingCode: true })).toBe("code");
  });
});

describe("正誤と記号", () => {
  it("正解・不正解・未回答", () => {
    expect(verdict(2, 2)).toBe("correct");
    expect(verdict(2, 1)).toBe("wrong");
    expect(verdict(2, null)).toBe("unanswered");
  });

  it("〇×の問題は記号をそのまま使い、ほかはA〜D", () => {
    expect(choiceSymbols(["○", "✕"])).toEqual({ symbols: ["〇", "×"], marksOnly: true });
    expect(choiceSymbols(["富士山", "北岳", "×"]).symbols).toEqual(["A", "B", "C"]);
  });
});

describe("参加者へ送るチーム一覧", () => {
  it("未登録のときだけ送る", async () => {
    const teams = [
      { code: "red", name: "赤", color: "#ff0000" },
      { code: "blue", name: "青", color: "#0000ff" },
    ];
    expect((await upload("player-teams", config({ mode: "team", teams }))).status).toBe(200);
    expect((await state<PlayerState>("player-teams", "player")).teams).toEqual(teams);
  });
});
