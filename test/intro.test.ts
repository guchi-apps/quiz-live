import { describe, expect, it } from "vitest";
import { introText } from "../src/client/common/intro";
import type { IntroView, PlayerState, ScreenState } from "../src/shared/protocol";
import { command, config, run, setup, state, upload } from "./helpers";

describe("操作説明（遊び方）", () => {
  it("待機中の印として配り、他の操作で消える", async () => {
    const participantId = await setup("intro-flow", { allowChange: true });
    await run("intro-flow", { type: "intro" });
    const screen = await state<ScreenState>("intro-flow", "screen");
    // 前の版へ戻しても待機として読めるように、段階は待機のまま
    expect(screen.phase).toBe("idle");
    expect(screen.intro).toEqual({ allowChange: true, scoring: "individual", next: 1 });
    expect((await state<PlayerState>("intro-flow", "player", participantId)).intro).not.toBeNull();

    await run("intro-flow", { type: "open" });
    expect((await state("intro-flow", "screen")).intro).toBeNull();
    // 出題中は映せない
    expect((await command("intro-flow", { type: "intro" })).status).toBe(409);
    await run("intro-flow", { type: "close" }, { type: "reveal" }, { type: "intro" });
    expect((await state("intro-flow", "screen")).intro?.next).toBe(2);
    // 締め切り・正解発表から映したときも、問題の画面へ戻せる
    await run("intro-flow", { type: "resume" });
    expect(await state("intro-flow", "screen")).toMatchObject({ phase: "reveal", intro: null });
  });

  it("チーム戦は順位の決め方を配る", async () => {
    const teams = [
      { code: "red", name: "赤", color: "#ff0000" },
      { code: "blue", name: "青", color: "#0000ff" },
    ];
    expect((await upload("intro-team", config({ mode: "team", teamScoring: "shared", teams }))).status).toBe(200);
    await run("intro-team", { type: "intro" });
    expect((await state<ScreenState>("intro-team", "screen")).intro?.scoring).toBe("shared");
  });

  it("押し直しの可否と順位の決め方で文面を出し分ける", () => {
    const text = (intro: Partial<IntroView>) =>
      introText({ allowChange: false, scoring: "individual", next: 1, ...intro });
    // 折り返し位置のゼロ幅空白は除いて比べる
    const plain = (value: string) => value.replaceAll("\u200B", "");
    expect(plain(text({}).steps[2]!.strong)).toBe("最初に押した答えで決まります。");
    expect(plain(text({ allowChange: true }).steps[2]!.strong)).toBe("締め切りまでなら押し直せます。");
    expect(text({}).steps.map((step) => step.title)).toEqual([
      "問題はスクリーンに表示",
      "スマホのボタンで回答",
      "制限時間あり",
      "速さは関係なし",
    ]);
    expect(plain(text({ scoring: "shared" }).steps[2]!.strong)).toContain("チームで1つの答え");
    expect(plain(text({ scoring: "average" }).steps[3]!.strong)).toContain("平均点");
    expect(plain(text({ scoring: "sum" }).steps[3]!.strong)).toContain("合計点");
    // 秒数は問題ごとに違えられるので出さない
    expect(JSON.stringify(text({}))).not.toMatch(/\d+秒/);
    expect(text({ next: 3 }).next).toBe("次の画面から 第3問 が始まります");
    expect(text({ next: null }).next).toBeNull();
  });
});
