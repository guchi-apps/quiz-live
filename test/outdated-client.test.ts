import { describe, expect, it } from "vitest";
import { CLIENT_GENERATION, type PlayerState, type ServerMessage } from "../src/shared/protocol";
import { answer, run, setup, socket, state } from "./helpers";

const questions = [
  { q: "順番", choices: ["あ", "い", "う", "え"], type: "order", answer: [2, 4, 3, 1] },
  { q: "数を伝えない複数選択", choices: ["あ", "い", "う"], type: "multi", hideCount: true, answer: [1, 2] },
];

/** 参加者としてつなぐ。`client`を省くと古い画面 */
async function join(eventId: string, participantId: string, client?: number) {
  const player = await socket(eventId, "player");
  player.send({ type: "hello", participantId, client });
  const nextVersion = async () => (await player.nextState<PlayerState>()).version;
  await nextVersion();
  return { ...player, nextVersion };
}

describe("古いファイルのままの参加者画面", () => {
  it("順番選択を出すと版を変えた状態が続けて届く。同じ問題では1回だけ", async () => {
    const participantId = await setup("outdated-order", { questions });
    const player = await join("outdated-order", participantId);
    await run("outdated-order", { type: "open" });
    const version = await player.nextVersion();
    expect(await player.nextVersion()).toBe(`${version}+reload`);

    // 読み込み直した後も古いままなら、繰り返さない
    const again = await join("outdated-order", participantId);
    again.send({ type: "answer", answerId: "c".repeat(32), round: 1, choice: 1 });
    const message = JSON.parse(await again.next()) as ServerMessage;
    expect(message).toMatchObject({ type: "answerResult", result: { status: "unknown", choice: null } });
  });

  it("問題の先出しと、数を伝えない複数選択でも読み込み直させる", async () => {
    const participantId = await setup("outdated-multi", { questions });
    const player = await join("outdated-multi", participantId);
    await run("outdated-multi", { type: "ready", number: 2 });
    const version = await player.nextVersion();
    expect(await player.nextVersion()).toBe(`${version}+reload`);
  });

  it("最新の画面には送らず、数を伝えない複数選択の1つだけの回答は受け付ける", async () => {
    const participantId = await setup("outdated-new", { questions });
    const player = await join("outdated-new", participantId, CLIENT_GENERATION);
    await run("outdated-new", { type: "open", number: 2 });
    const version = await player.nextVersion();
    const { question } = await state<PlayerState>("outdated-new", "player", participantId);
    expect(await answer("outdated-new", participantId, "d".repeat(32), question!.round, 1)).toMatchObject({
      status: "accepted",
      choice: 1,
    });
    await run("outdated-new", { type: "close" });
    expect(await player.nextVersion()).toBe(version);
  });
});
