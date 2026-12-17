import { describe, expect, it } from "vitest";
import {
  adminPageUrl,
  adminStore,
  browsingNumber,
  confirmationFor,
  correctRate,
  homeNumber,
  isAvailable,
  keptChoice,
  plannedAction,
  liveAlert,
  mainAction,
  nextNumber,
  nextScreen,
  pickedNumber,
  posterPages,
  remaining,
  screenChoice,
  skipAction,
  stepBrowsing,
  textColorOn,
  viewOf,
} from "../src/client/admin/model";
import { createdStore } from "../src/client/admin/model";
import { nextQuestionNumber } from "../src/shared/next";
import { screenOf } from "../src/client/player/model";
import { buildCsv } from "../src/server/export";
import type { AdminState, PlayerState } from "../src/shared/protocol";
import { parseConfig } from "../src/shared/config";
import {
  create,
  ADMIN_KEY,
  answer,
  command,
  config,
  countRows,
  request,
  run,
  setup,
  state,
  stubOf,
  upload,
} from "./helpers";

const admin = (path: string, method = "GET") =>
  request(path, { method, headers: { Authorization: `Bearer ${ADMIN_KEY}` } });

describe("管理キー", () => {
  it("無いと書き出しも削除もできない", async () => {
    await setup("adm-auth");
    for (const [method, path] of [
      ["GET", "/api/events/adm-auth/export?kind=answers"],
      ["DELETE", "/api/events/adm-auth/data"],
    ] as const) {
      expect((await request(path, { method })).status).toBe(401);
      const wrong = { method, headers: { Authorization: "Bearer wrong" } };
      expect((await request(path, wrong)).status).toBe(401);
    }
    expect((await state("adm-auth", "admin")).configured).toBe(true);
  });
});

describe("結果の書き出し", () => {
  it("回答の一覧をBOM付きのCSVにする", async () => {
    const id = await setup("adm-csv");
    await run("adm-csv", { type: "open" });
    const { question } = await state("adm-csv", "screen");
    await answer("adm-csv", id, "answer-0001", question!.round, 3);

    const response = await admin("/api/events/adm-csv/export?kind=answers");
    expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    // 回答時間はテストの実行時間で変わるので、形だけを確かめる
    expect(new TextDecoder().decode(bytes).replace(/\d+\.\d\d/g, "T")).toBe(
      "ニックネーム,チーム,第1問（正解: う）,第2問（正解: 〇）,第1問 回答時間（秒）,第2問 回答時間（秒）,数値予想問題1（正解: 333）\r\n" +
        "たろう,,う,,T,,\r\n",
    );
    expect((await admin("/api/events/adm-csv/export?kind=x")).status).toBe(400);
  });

  it("名前が数式として開かれないようにし、区切り文字は引用する", () => {
    const parsed = parseConfig(config());
    if (!parsed.ok) throw new Error("設定");
    const csv = buildCsv("ranking", {
      config: parsed.config,
      participants: [],
      answers: new Map(),
      guesses: new Map(),
      standings: {
        teams: [],
        ties: [],
        tiebreaks: [],
        individuals: ['=HYPERLINK("x")', "a,b", "-5"].map((nickname, index) => ({
          participantId: String(index),
          rank: index + 1,
          nickname,
          teamName: null,
          score: 1,
          correct: 1,
          time: 1234,
        })),
      },
    });
    expect(csv.split("\r\n").slice(1, 4)).toEqual([
      `1,"'=HYPERLINK(""x"")",,1,1,1.23`,
      '2,"a,b",,1,1,1.23',
      "3,-5,,1,1,1.23",
    ]);
  });

  it("設定が無ければ書き出せない", async () => {
    await create("adm-empty");
    expect((await admin("/api/events/adm-empty/export?kind=ranking")).status).toBe(409);
  });
});

describe("大会のデータ削除", () => {
  const register = (eventId: string) =>
    request(`/api/events/${eventId}/participants`, {
      method: "POST",
      body: JSON.stringify({ requestId: "request-id-000001", nickname: "はなこ" }),
    });

  it("全部消して終了を知らせ、同じIDに読み込めば使い直せる", async () => {
    const id = await setup("adm-delete");
    await run("adm-delete", { type: "open" });
    const before = (await state("adm-delete", "screen")).question!.round;
    await answer("adm-delete", id, "answer-0001", before, 1);

    expect((await admin("/api/events/adm-delete/data", "DELETE")).status).toBe(200);
    const player = await state<PlayerState>("adm-delete", "player", id);
    expect(player).toMatchObject({ ended: true, configured: false, title: "", me: null });
    // 登録済みの端末でも「接続中…」や復帰コードのままにしない
    expect(
      screenOf({ state: player, hasIdentity: true, teamCode: null, recovering: false, showingCode: true }),
    ).toEqual({ name: "message", message: "この大会は終了しました" });
    expect(await state<AdminState>("adm-delete", "admin")).toMatchObject({
      participantCount: 0,
      questions: [],
      phase: "idle",
    });
    expect(await countRows("adm-delete", "answers")).toBe(0);
    expect((await register("adm-delete")).status).toBe(410);

    expect((await upload("adm-delete", config())).status).toBe(200);
    expect((await state("adm-delete", "player")).ended).toBeUndefined();
    expect((await register("adm-delete")).status).toBe(200);
    await run("adm-delete", { type: "open" });
    // 通し番号は戻さない
    expect((await state("adm-delete", "screen")).question!.round).toBeGreaterThan(before);
    expect(await stubOf("adm-delete").getState("admin", null)).toMatchObject({ participantCount: 1 });
  });
});

describe("司会用画面の判定", () => {
  const adminState = (eventId: string) => state<AdminState>(eventId, "admin");

  it("今押すボタンが進行に合わせて変わる", async () => {
    await setup("adm-flow");
    const label = async () => mainAction(await adminState("adm-flow"))?.label ?? null;

    // 1問目の前は遊び方を映し、映したら出題
    expect(await label()).toBe("操作説明を映す");
    await run("adm-flow", { type: "intro" });
    expect(await label()).toBe("第1問を出す（問題だけ）");
    await run("adm-flow", { type: "ready" });
    expect(await label()).toBe("選択肢を出してスタート");
    await run("adm-flow", { type: "start", number: 1 });
    expect(await label()).toBe("締め切る");
    await run("adm-flow", { type: "close" });
    expect(await label()).toBe("回答人数を確認");
    expect(mainAction(await adminState("adm-flow"))?.sub).toBe("スクリーンに人数が出て、続けて正解が光ります");
    await run("adm-flow", { type: "reveal" }, { type: "open" }, { type: "close" }, { type: "reveal" });
    expect(await label()).toBe("最終ランキングを出す");
    await run("adm-flow", { type: "ranking" });
    expect(await label()).toBeNull();
  });

  it("選択肢を出して開始するボタンだけ色を分ける", async () => {
    await setup("adm-go");
    expect(mainAction(await adminState("adm-go"))?.go).toBeFalsy();
    await run("adm-go", { type: "intro" });
    expect(mainAction(await adminState("adm-go"))).toMatchObject({ ready: true, command: { type: "ready" } });
    await run("adm-go", { type: "ready" });
    expect(mainAction(await adminState("adm-go"))).toMatchObject({ go: true, command: { type: "start", number: 1 } });
    await run("adm-go", { type: "start", number: 1 });
    expect(mainAction(await adminState("adm-go"))?.go).toBeFalsy();
  });

  it("操作説明はスクリーンの表示の「説明」で、待機へ戻すと消える", async () => {
    await setup("adm-intro");
    const current = () => adminState("adm-intro");
    expect(isAvailable("intro", await current())).toBe(true);
    await run("adm-intro", { type: "intro" });
    expect(screenChoice(await current())).toBe("intro");
    expect(isAvailable("intro", await current())).toBe(false);
    expect(isAvailable("idle", await current())).toBe(true);
    await run("adm-intro", { type: "idle" });
    expect(screenChoice(await current())).toBe("idle");
    // 1問出した後の待機では、大きなボタンは次の問題
    await run("adm-intro", { type: "open" }, { type: "close" }, { type: "idle" });
    expect(mainAction(await current())?.label).toBe("第2問を出す（問題だけ）");
  });

  it("ランキング・待機へ切り替えても、直前の問題の画面へ戻せる", async () => {
    await setup("adm-resume", { revealHighlight: "manual" });
    const current = () => adminState("adm-resume");
    expect(screenChoice(await current())).toBe("idle");
    expect(isAvailable("resume", await current())).toBe(false);

    await run("adm-resume", { type: "open" }, { type: "close" }, { type: "reveal" }, { type: "highlight" });
    expect(screenChoice(await current())).toBe("resume");
    // ランキング↔待機を行き来しても、戻す先は失わない
    await run("adm-resume", { type: "ranking" }, { type: "idle" }, { type: "ranking" });
    expect(screenChoice(await current())).toBe("ranking");
    expect(isAvailable("resume", await current())).toBe(true);

    await run("adm-resume", { type: "resume" });
    const back = await current();
    expect(back).toMatchObject({ phase: "reveal", resumable: false });
    expect(back.question?.number).toBe(1);
    // 強調は押し直さなくてよい
    expect(mainAction(back)?.label).toBe("第2問を出す（問題だけ）");
    expect((await state("adm-resume", "screen")).phase).toBe("reveal");
  });

  it("出題・設定の保存・出題中の中止の後は戻せない", async () => {
    await setup("adm-noresume");
    const resumable = async () => (await adminState("adm-noresume")).resumable;
    await run("adm-noresume", { type: "open" }, { type: "close" }, { type: "idle" });
    expect(await resumable()).toBe(true);
    await run("adm-noresume", { type: "open" });
    expect(await resumable()).toBe(false);
    await run("adm-noresume", { type: "idle" });
    expect(await resumable()).toBe(false);
    expect((await command("adm-noresume", { type: "resume" })).status).toBe(409);
    expect((await adminState("adm-noresume")).phase).toBe("idle");

    // 回答0件の待機中は設定を変えられる。変えた後は古い番号へ戻さない
    await run("adm-noresume", { type: "open", number: 1 }, { type: "close" }, { type: "idle" });
    expect(await resumable()).toBe(true);
    expect((await upload("adm-noresume", config())).status).toBe(200);
    expect(await resumable()).toBe(false);
  });

  it("司会の操作で強調する大会は、正解発表の後に「正解を出す」を押す", async () => {
    await setup("adm-manual", { revealHighlight: "manual" });
    const label = async () => mainAction(await adminState("adm-manual"))?.label ?? null;
    await run("adm-manual", { type: "open" }, { type: "close" });
    expect(mainAction(await adminState("adm-manual"))).toMatchObject({
      label: "回答人数を確認",
      sub: "スクリーンに人数が出ます（正解はまだ出ません）",
    });
    await run("adm-manual", { type: "reveal" });
    expect(await label()).toBe("正解を出す");
    expect(isAvailable("highlight", await adminState("adm-manual"))).toBe(true);
    await run("adm-manual", { type: "highlight" });
    expect(await label()).toBe("第2問を出す（問題だけ）");
    expect(isAvailable("highlight", await adminState("adm-manual"))).toBe(false);
  });

  it("取り返しのつかない操作だけ確認する", async () => {
    await setup("adm-confirm");
    await run("adm-confirm", { type: "open" });
    const open = await adminState("adm-confirm");
    expect(confirmationFor({ type: "close" }, open, 5000)).not.toBeNull();
    expect(confirmationFor({ type: "close" }, open, 0)).toBeNull();
    expect(confirmationFor({ type: "idle" }, open, 0)).not.toBeNull();

    await run("adm-confirm", { type: "close" });
    const closed = await adminState("adm-confirm");
    expect(confirmationFor({ type: "open" }, closed, 0)).toBeNull();
    expect(confirmationFor({ type: "open", number: 1 }, closed, 0)).not.toBeNull();
    expect(confirmationFor({ type: "open", number: 2 }, closed, 0)).toBeNull();
    expect(confirmationFor({ type: "resetAnswers" }, closed, 0)).not.toBeNull();
    expect(confirmationFor({ type: "resetAll" }, closed, 0)).not.toBeNull();
  });

  it("URLの#で画面を選び、画面名でなければ進行にする", () => {
    expect(viewOf("#settings")).toBe("settings");
    expect(viewOf("#results")).toBe("results");
    for (const hash of ["", "#live", "#questions-card"]) expect(viewOf(hash)).toBe("live");
  });

  it("進行以外の画面の帯は、締め切りか正解発表を待つ間だけ出す", async () => {
    const id = await setup("adm-alert");
    expect(liveAlert(await adminState("adm-alert"))).toBeNull();
    await run("adm-alert", { type: "open" });
    const { question } = await state("adm-alert", "screen");
    await answer("adm-alert", id, "answer-0001", question!.round, 1);
    expect(liveAlert(await adminState("adm-alert"))).toBe("第1問を出題中（回答 1 / 1）");
    await run("adm-alert", { type: "close" });
    expect(liveAlert(await adminState("adm-alert"))).toBe("第1問を締め切りました（正解発表の前です）");
    await run("adm-alert", { type: "reveal" });
    expect(liveAlert(await adminState("adm-alert"))).toBeNull();
  });

  it("残り時間は制限時間の後に猶予時間を減らす", () => {
    const question = { remainingMs: 2000, graceRemainingMs: 10000 } as Parameters<typeof remaining>[0];
    expect(remaining(question, 500)).toEqual({ limitMs: 1500, graceMs: 10000 });
    expect(remaining(question, 3000)).toEqual({ limitMs: 0, graceMs: 9000 });
  });

  it("正解率は回答した人のうち正解した人で出し、出せないときは出さない", () => {
    const rate = (counts: number[], tiebreak = false) =>
      correctRate({
        current: { answer: 2, counts },
        tiebreak: tiebreak ? {} : null,
      } as unknown as AdminState);
    expect(rate([17, 8])).toEqual({ percent: 32, count: 8 });
    expect(rate([0, 200])).toEqual({ percent: 100, count: 200 });
    expect(rate([0, 0])).toBeNull();
    expect(rate([1, 1], true)).toBeNull();
    expect(correctRate({ current: null, tiebreak: null } as unknown as AdminState)).toBeNull();
  });

  it("管理キーを保存し、使えない保存先でもその場では覚える", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {},
    };
    const store = adminStore(broken);
    store.saveKey("k");
    store.remember("a");
    store.remember("b");
    store.remember("a");
    expect(store.key()).toBe("k");
    expect(store.recent()).toEqual(["a", "b"]);
  });

  it("ポスターはチーム戦ならチームごと、個人戦なら1枚", async () => {
    const teams = [
      { code: "red-1", name: "赤", color: "#d7263d" },
      { code: "blue-2", name: "青", color: "#1b6ca8" },
    ];
    await upload("adm-team", config({ mode: "team", teams }));
    const pages = posterPages(await adminState("adm-team"), "https://q.example", "adm-team");
    expect(pages.map((page) => page.url)).toEqual([
      "https://q.example/e/adm-team/t/red-1",
      "https://q.example/e/adm-team/t/blue-2",
    ]);

    // 共通のQRコードでチームを選ぶなら、チーム戦でも1枚
    await upload("adm-select", config({ mode: "team", teams, teamJoin: "select" }));
    expect(posterPages(await adminState("adm-select"), "https://q.example", "adm-select")).toMatchObject([
      { url: "https://q.example/e/adm-select", chooseTeam: true },
    ]);

    await upload("adm-solo", config());
    expect(posterPages(await adminState("adm-solo"), "https://q.example", "adm-solo")).toMatchObject([
      { heading: "テスト大会", url: "https://q.example/e/adm-solo" },
    ]);
    await create("adm-none");
    expect(posterPages(await adminState("adm-none"), "https://q.example", "adm-none")).toEqual([]);

    expect(textColorOn("#ffee00")).toBe("#000000");
    expect(textColorOn("#1b6ca8")).toBe("#ffffff");
  });
});

describe("問題の先出し", () => {
  const adminState = (eventId: string) => state<AdminState>(eventId, "admin");

  it("問題文と回答時間だけを配り、正解・解説は送らず、回答も受け付けない", async () => {
    const id = await setup("adm-standby");
    await run("adm-standby", { type: "ready" });
    for (const role of ["screen", "player"] as const) {
      const got = await state("adm-standby", role, id);
      expect(got.phase).toBe("idle");
      expect(got.question).toBeNull();
      expect(Object.keys(got.standby!).sort()).toEqual(["choices", "number", "points", "seconds", "text", "total"]);
    }
    const player = await state<PlayerState>("adm-standby", "player", id);
    expect(screenOf({ state: player, hasIdentity: true, teamCode: null, recovering: false, showingCode: false }).name).toBe("standby");
    expect((await adminState("adm-standby")).questions[0]!.asked).toBe(false);

    await run("adm-standby", { type: "start", number: 1 });
    const started = await state("adm-standby", "screen");
    expect(started.phase).toBe("question");
    expect(started.standby).toBeNull();
  });

  it("待機にすると引っ込み、出し直しの回答は開始するまで消さない", async () => {
    const id = await setup("adm-standby-again");
    await run("adm-standby-again", { type: "open" });
    const { question } = await state("adm-standby-again", "screen");
    await answer("adm-standby-again", id, "answer-0001", question!.round, 1);
    await run("adm-standby-again", { type: "close" }, { type: "ready", number: 1 });
    expect(await countRows("adm-standby-again", "answers")).toBe(1);

    const standing = await adminState("adm-standby-again");
    // 直前の締め切りへ戻せるので、「進行中」は選択済みにしない
    expect(screenChoice(standing)).toBeNull();
    expect(isAvailable("resume", standing)).toBe(true);
    expect(confirmationFor({ type: "start", number: 1 }, standing, 0)?.ok).toBe("出し直す");
    expect(isAvailable("idle", standing)).toBe(true);

    await run("adm-standby-again", { type: "idle" });
    expect((await state("adm-standby-again", "screen")).standby).toBeNull();
    expect((await command("adm-standby-again", { type: "start", number: 1 })).status).toBe(409);
    expect(await countRows("adm-standby-again", "answers")).toBe(1);

    await run("adm-standby-again", { type: "ready", number: 1 }, { type: "start", number: 1 });
    expect(await countRows("adm-standby-again", "answers")).toBe(0);
  });

  it("別の問題に替わった後の開始は断り、始まった後の押し直しはそのまま通す", async () => {
    await setup("adm-standby-stale");
    await run("adm-standby-stale", { type: "ready", number: 1 }, { type: "ready", number: 2 });
    expect((await command("adm-standby-stale", { type: "start", number: 1 })).status).toBe(409);
    expect((await state("adm-standby-stale", "screen")).standby?.number).toBe(2);
    await run("adm-standby-stale", { type: "start", number: 2 });
    const { question } = await state("adm-standby-stale", "screen");
    await run("adm-standby-stale", { type: "start", number: 2 });
    expect((await state("adm-standby-stale", "screen")).question?.round).toBe(question!.round);
  });

  it("一覧で選んだ問題が、大きなボタンと次の画面に入る", async () => {
    await setup("adm-pick");
    const idle = await adminState("adm-pick");
    expect(mainAction(idle, 2)).toMatchObject({ label: "第2問を出す（問題だけ）", command: { type: "ready", number: 2 } });
    expect(nextScreen(idle, 2)).toMatchObject({ screen: { standby: { number: 2 } } });
    // 選ばなければ、1問目の前は操作説明
    expect(nextScreen(idle, null)).toMatchObject({ screen: { intro: { next: 1 } } });

    await run("adm-pick", { type: "ready", number: 2 });
    const standing = await adminState("adm-pick");
    expect(pickedNumber(standing, 2)).toBeNull();
    expect(homeNumber(standing)).toBe(2);
    expect(nextScreen(standing, null)).toMatchObject({ screen: { phase: "question", question: { number: 2 } } });
    // 出している問題とは別の問題を選び直せる
    expect(mainAction(standing, 1)?.command).toEqual({ type: "ready", number: 1 });
  });

  it("先出し中に「進行中」で、直前の正解発表へ戻れる", async () => {
    await setup("adm-standby-resume");
    await run("adm-standby-resume", { type: "ready" });
    expect(screenChoice(await adminState("adm-standby-resume"))).toBe("resume");

    await run("adm-standby-resume", { type: "start", number: 1 }, { type: "close" }, { type: "reveal" }, { type: "ready" });
    expect(screenChoice(await adminState("adm-standby-resume"))).toBeNull();
    await run("adm-standby-resume", { type: "resume" });
    const back = await state("adm-standby-resume", "screen");
    expect(back).toMatchObject({ phase: "reveal", question: { number: 1 } });
    expect(back.standby).toBeNull();
  });

  it("締め切り後・正解を出す前に選んだ問題は、2つ目のボタンで出せる", async () => {
    await setup("adm-pick-closed", { revealHighlight: "manual" });
    const current = () => adminState("adm-pick-closed");
    await run("adm-pick-closed", { type: "open" });
    expect(skipAction(await current(), 2)).toBeNull();

    await run("adm-pick-closed", { type: "close" });
    expect(skipAction(await current(), null)).toBeNull();
    expect(mainAction(await current(), 2)?.command).toEqual({ type: "reveal" });
    expect(skipAction(await current(), 2)).toMatchObject({
      label: "発表せずに第2問を出す（問題だけ）",
      command: { type: "ready", number: 2 },
    });

    await run("adm-pick-closed", { type: "reveal" });
    expect(mainAction(await current(), 2)?.command).toEqual({ type: "highlight" });
    expect(skipAction(await current(), 2)?.label).toBe("正解を出さずに第2問を出す（問題だけ）");

    await run("adm-pick-closed", { type: "highlight" });
    expect(skipAction(await current(), 2)).toBeNull();
    expect(mainAction(await current(), 2)?.command).toEqual({ type: "ready", number: 2 });
  });

  it("モーダルで選んだ映すものが、大きなボタンと次の画面に入る", async () => {
    await setup("adm-planned");
    const current = () => adminState("adm-planned");
    const idle = await current();
    // 待機中の「待機」と、戻せない「進行中」は、選ばないのと同じ
    expect(keptChoice(idle, "idle")).toBeNull();
    expect(keptChoice(idle, "resume")).toBeNull();
    expect(plannedAction(idle, null)).toBeNull();
    expect(plannedAction(idle, "ranking")).toMatchObject({ label: "ランキングを映す", command: { type: "ranking" } });
    expect(nextScreen(idle, null, "ranking")).toMatchObject({ screen: { phase: "ranking" } });
    expect(nextScreen(idle, null, "intro")).toMatchObject({ screen: { intro: { next: 1 } } });

    await run("adm-planned", { type: "open" });
    const asking = await current();
    expect(keptChoice(asking, "ranking")).toBeNull();
    expect(plannedAction(asking, "idle")?.label).toBe("出題を中止して待機にする");
    expect(nextScreen(asking, null, "idle")).toMatchObject({ screen: { phase: "idle", question: null } });

    await run("adm-planned", { type: "close" }, { type: "reveal" }, { type: "ranking" });
    const ranking = await current();
    expect(plannedAction(ranking, "resume")?.command).toEqual({ type: "resume" });
    expect(nextScreen(ranking, null, "resume")).toEqual({ note: "直前の画面に戻ります" });
    // 映している間に同じものは選べず、普段の進行に戻る
    expect(keptChoice(ranking, "ranking")).toBeNull();
  });

  it("次の画面は、締め切り・人数・正解の順に進む", async () => {
    await setup("adm-next-screen", { revealHighlight: "manual" });
    const next = async () => nextScreen(await adminState("adm-next-screen"), null);
    await run("adm-next-screen", { type: "open" });
    expect(await next()).toMatchObject({ screen: { phase: "closed", reveal: null } });
    await run("adm-next-screen", { type: "close" });
    expect(await next()).toMatchObject({ screen: { phase: "reveal", reveal: { highlightInMs: null } } });
    await run("adm-next-screen", { type: "reveal" });
    expect(await next()).toMatchObject({ screen: { phase: "reveal", reveal: { highlightInMs: 0 } } });
  });
});

describe("次に出す問題の番号", () => {
  it("まだ出していない一番小さい番号で、足切りした範囲は指さない", () => {
    expect(nextQuestionNumber(8, [], 0)).toBe(1);
    expect(nextQuestionNumber(8, [1, 5], 0)).toBe(2);
    expect(nextQuestionNumber(8, [1, 2, 5], 5)).toBe(6);
    expect(nextQuestionNumber(5, [1, 2, 5], 5)).toBeNull();
    expect(nextQuestionNumber(3, [1, 2, 3], 0)).toBeNull();
  });

  it("サーバーも司会画面も、飛ばした問題を次にする", async () => {
    await setup("adm-skip");
    await run("adm-skip", { type: "open", number: 2 }, { type: "close" }, { type: "reveal" });
    expect(nextNumber(await state<AdminState>("adm-skip", "admin"))).toBe(1);
    await run("adm-skip", { type: "ready" });
    expect((await state("adm-skip", "screen")).standby?.number).toBe(1);
  });

  it("古い司会画面の番号なしの出題は、表示と違う問題になるなら断る", async () => {
    await setup("adm-old-open");
    await run("adm-old-open", { type: "open", number: 2 }, { type: "close" }, { type: "reveal" });
    expect((await command("adm-old-open", { type: "open" })).status).toBe(409);
    expect((await state("adm-old-open", "screen")).phase).toBe("reveal");
    await run("adm-old-open", { type: "open", number: 1 });
    expect((await state("adm-old-open", "screen")).question?.number).toBe(1);
  });
});

describe("問題のカードの下見", () => {
  /** 判定に使う項目だけを持つ状態。`asked`は問題ごとの出題済み */
  const of = (asked: boolean[], question: number | null = null, tiebreak = false) =>
    ({
      questions: asked.map((value, index) => ({ number: index + 1, asked: value })),
      question: question === null ? null : { number: question },
      tiebreak: tiebreak ? {} : null,
    }) as unknown as AdminState;

  it("今の問題から前後へ移り、戻ると普段の表示になる", () => {
    const now = of([true, true, false], 2);
    expect(homeNumber(now)).toBe(2);
    expect(stepBrowsing(now, null, 1)).toBe(3);
    expect(stepBrowsing(now, 3, -1)).toBeNull();
    expect(stepBrowsing(now, 3, 1)).toBeUndefined();
    expect(stepBrowsing(now, null, -1)).toBe(1);
    expect(stepBrowsing(now, 1, -1)).toBeUndefined();
  });

  it("問題が出ていないときは、次に出る問題を基準にする", () => {
    const waiting = of([true, false, false]);
    expect(homeNumber(waiting)).toBe(2);
    expect(stepBrowsing(waiting, null, -1)).toBe(1);
  });

  it("全問の出題後と同点決勝中は、最後の問題の次を普段の表示にする", () => {
    for (const done of [of([true, true]), of([true, true], null, true)]) {
      expect(homeNumber(done)).toBeNull();
      expect(stepBrowsing(done, null, -1)).toBe(2);
      expect(stepBrowsing(done, 2, 1)).toBeNull();
      expect(stepBrowsing(done, null, 1)).toBeUndefined();
    }
  });

  it("見ていた問題が今の問題になるか無くなると、普段の表示に戻る", () => {
    expect(browsingNumber(of([true, true, false], 2), 2)).toBeNull();
    expect(browsingNumber(of([true, false], 1), 3)).toBeNull();
    expect(browsingNumber(of([true, false, false], 1), 3)).toBe(3);
  });
});

describe("司会画面のURL", () => {
  it("開いているサイトと大会IDから作り、キーは含めない", () => {
    expect(adminPageUrl("https://q.example", "k7mq3x")).toBe("https://q.example/admin/?event=k7mq3x");
  });
});

describe("作った直後の小窓の内容", () => {
  it("保存した内容を読み直せ、消した後と壊れた値では出さない", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    createdStore(storage).save("abc234", "sample-key");
    expect(createdStore(storage).read()).toEqual({ eventId: "abc234", accessKey: "sample-key" });
    createdStore(storage).clear();
    expect(createdStore(storage).read()).toBeNull();
    for (const key of ["quiz-live:created"]) values.set(key, "{");
    expect(createdStore(storage).read()).toBeNull();
    expect(createdStore(null).read()).toBeNull();
  });
});
