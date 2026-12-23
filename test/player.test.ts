import { describe, expect, it } from "vitest";
import { choiceSymbols, pickGuide } from "../src/client/common/choices";
import {
  answerMark,
  answerView,
  cutScoreLabel,
  guessView,
  outdated,
  parseGuess,
  receiptFromState,
  screenOf,
  verdict,
  watchingReveal,
  type Receipt,
} from "../src/client/player/model";
import { formatTotalSeconds } from "../src/client/common/seconds";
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
    sharedAnswer: false,
    answerTargets: 1,
    question: {
      round: 5,
      number: 1,
      total: 2,
      text: "1問目",
      choices: ["あ", "い", "う", "え"],
      points: 1,
      seconds: 15,
      hasNote: false,
      allowChange: false,
      remainingMs: 10_000,
      graceRemainingMs: 10_000,
    },
    reveal: null,
    ranking: null,
    tiebreak: null,
    intro: null,
    me: { nickname: "たろう", team: null, answer, teamAnswer: null, tiebreak: null, standing: null },
    teams: [],
    teamJoin: "url",
    screenQr: true,
    ...overrides,
  } satisfies PlayerState;
}

const pending = { answerId: "a", round: 5, choice: 2 };

describe("脱落した人の正解発表", () => {
  it("回答が残っている問題は正誤を出し、回答の無い問題は観戦にする", () => {
    const me = playerState().me!;
    expect(watchingReveal({ ...me, eliminated: true, answer: 2 })).toBe(false);
    expect(watchingReveal({ ...me, eliminated: true, answer: null })).toBe(true);
    expect(watchingReveal({ ...me, eliminated: false, answer: null })).toBe(false);
    expect(watchingReveal(null)).toBe(false);
  });
});

describe("版が変わったときの読み込み直し", () => {
  it("開いた後に版が変わったときだけ読み込み直す", () => {
    expect(outdated(undefined, playerState({ version: "1.0.0" }))).toBe(false);
    expect(outdated("1.0.0", playerState({ version: "1.0.0" }))).toBe(false);
    expect(outdated("1.0.0", playerState({ version: "1.1.0" }))).toBe(true);
    // 版を送らないサーバーへ戻したときは、そのまま使い続ける
    expect(outdated("1.0.0", playerState())).toBe(false);
  });
});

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

describe("未送信の印", () => {
  const none = { delivery: "none", canAnswer: true } as const;
  const sent = { delivery: "sent", canAnswer: true } as const;

  it("送れていない間は未送信、送れたら送信済み", () => {
    expect(answerMark("question", none, 9000, false)).toBe("unsent");
    expect(answerMark("question", { delivery: "sending", canAnswer: false }, 9000, false)).toBe("sending");
    expect(answerMark("question", { delivery: "sent", canAnswer: false }, 9000, false)).toBe("sent");
  });

  it("送った後に自分で選び直したら、送り直すまで未送信にする", () => {
    expect(answerMark("question", sent, 9000, true)).toBe("changed");
    expect(answerMark("question", sent, 9000, false)).toBe("sent");
    expect(answerMark("question", { delivery: "sending", canAnswer: true }, 9000, true)).toBe("changed");
  });

  it("締め切り後・間に合わない回答・観戦中は出さない", () => {
    expect(answerMark("closed", none, 9000, false)).toBeNull();
    expect(answerMark("question", none, 0, false)).toBeNull();
    expect(answerMark("question", { delivery: "late", canAnswer: false }, 9000, false)).toBeNull();
    expect(answerMark("question", { delivery: "none", canAnswer: false }, 9000, false)).toBeNull();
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
    const intro = { allowChange: false, scoring: "individual", next: 1 } as const;
    expect(name({ state: playerState({ phase: "idle", question: null, intro }) })).toBe("intro");
    // 未登録の人は、説明中でも登録画面
    expect(name({ state: playerState({ phase: "idle", question: null, intro, me: null }), hasIdentity: false })).toBe(
      "register",
    );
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

  it("共通のQRコードでチームを選ぶ設定では、チームの無いURLでも登録画面", () => {
    const team = playerState({
      mode: "team",
      teamJoin: "select",
      me: null,
      teams: [{ code: "red", name: "赤", color: "#ff0000" }],
    });
    const joining = { hasIdentity: false, state: team };
    expect(name({ ...joining, teamCode: null })).toBe("register");
    expect(name({ ...joining, teamCode: "red" })).toBe("register");
    // 印刷したチームのURLに誤りがあれば、選ばせずに知らせる
    expect(name({ ...joining, teamCode: "blue" })).toBe("message");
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

  it("〇×の問題は記号をそのまま使い、ほかは1〜4", () => {
    expect(choiceSymbols(["○", "✕"])).toEqual({ symbols: ["〇", "×"], marksOnly: true });
    expect(choiceSymbols(["富士山", "北岳", "×"]).symbols).toEqual(["1", "2", "3"]);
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

describe("同点決勝", () => {
  const tiebreak = {
    round: 7,
    number: 1,
    text: "高さは？",
    unit: "m",
    seconds: 30,
    allowChange: false,
    remainingMs: 10_000,
    graceRemainingMs: 10_000,
    groups: [{ rank: 1, count: 2 }],
    result: null,
  };
  const guessing = (me: { value: number | null; by?: { nickname: string; mine: boolean } | null } | null) =>
    playerState({
      question: null,
      tiebreak,
      me: { nickname: "たろう", team: null, answer: null, teamAnswer: null, tiebreak: me && { by: null, ...me }, standing: null },
    });

  it("対象者だけが入力でき、送った後は押せない", () => {
    expect(guessView(guessing({ value: null }), null, null, 5000).canAnswer).toBe(true);
    expect(guessView(guessing(null), null, null, 5000).canAnswer).toBe(false);
    expect(guessView(guessing({ value: null }), null, null, 0).canAnswer).toBe(false);
    const pending = { answerId: "a", round: 7, value: 330 };
    expect(guessView(guessing({ value: null }), pending, null, 5000)).toEqual({
      value: 330,
      delivery: "sending",
      canAnswer: false,
    });
    const receipt = receiptFromState(guessing({ value: 0 }), null);
    expect(guessView(guessing({ value: null }), null, receipt, 5000)).toMatchObject({
      value: 0,
      delivery: "sent",
    });
  });

  it("全角や桁区切りも数値にする", () => {
    expect(["３３３", "1,234.5", " -3 ", "0"].map(parseGuess)).toEqual([333, 1234.5, -3, 0]);
    expect(["", "abc", "1e3", "3m", "10000000000"].map(parseGuess)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("回答時間の合計の表示", () => {
  it("正解が0問なら秒数を出さない", () => {
    expect(formatTotalSeconds(0, 0)).toBe("—");
    expect(formatTotalSeconds(2340, 2)).toBe("2.34秒");
  });
});

describe("答え方の案内", () => {
  const send = "、最後に「回答を送信する」を押してください";
  it("答え方ごとに、何の問題かと送信までの押し方を出す", () => {
    expect(pickGuide({ kind: "order" })).toEqual({ title: "順番を答える問題です", how: `正しい順にボタンを押して${send}` });
    expect(pickGuide({ kind: "multi", count: 2 })).toEqual({ title: "答えを2つ選ぶ問題です", how: `ボタンを2つ押して${send}` });
    expect(pickGuide({ kind: "multi", count: null })).toEqual({
      title: "正解をすべて選ぶ問題です",
      how: `当てはまるボタンをすべて押して${send}`,
    });
  });
});

describe("足切りの得点の見出し", () => {
  it("2回目以降は、累計ではなく前の足切りの後の分だと分かる", () => {
    expect(cutScoreLabel(1)).toBe("第1回の足切りまでの得点");
    expect(cutScoreLabel(2)).toBe("第1回の足切りの後の得点");
  });
});
