import { describe, expect, it } from "vitest";
import { soundChangeResult } from "../src/client/admin/events-model";
import { startLabel, shiftEarlier } from "../src/client/admin/sound-tuner-model";
import { cueOf, holdsDeadline, loadSounds, momentsBetween, nextDeadline, playback, soundAction, soundFor, type Scene } from "../src/client/common/sound-model";
import { timerView } from "../src/client/screen/logic";
import { leadMs } from "../src/shared/config";
import { defaultSoundZeroMs, MAX_SOUND_BYTES, SOUND_ZERO_HEADER, type ScreenState } from "../src/shared/protocol";
import { ADMIN_KEY, create, request, run, setup, state } from "./helpers";

// 中身は読まれないので、ID3タグの印だけを持つ架空のデータ
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
const KEY = "helper-key-1";

const call = (path: string, key: string | null, init: RequestInit = {}) =>
  request(path, { ...init, headers: key === null ? {} : { Authorization: `Bearer ${key}` } });
const put = (key = ADMIN_KEY, body: Uint8Array = MP3) => call("/api/sound", key, { method: "PUT", body });
const zero = (value: unknown, key = ADMIN_KEY) =>
  call("/api/sound", key, { method: "PATCH", body: JSON.stringify({ zeroMs: value }) });
const listen = (eventId: string, key: string | null) => call(`/api/events/${eventId}/sound`, key);

describe("効果音のAPI", () => {
  it("司会用画面を開ける人（管理者キー・その大会のアクセスキー）だけが聴ける", async () => {
    await create("snd-own");
    await create("snd-other");
    expect(
      (await call("/api/events/snd-own/access-key", ADMIN_KEY, {
        method: "PUT",
        body: JSON.stringify({ accessKey: KEY }),
      })).status,
    ).toBe(200);
    expect((await put()).status).toBe(200);

    for (const key of [ADMIN_KEY, KEY]) {
      const response = await listen("snd-own", key);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get(SOUND_ZERO_HEADER)).toBe(String(defaultSoundZeroMs("countdown10")));
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP3);
    }
    expect((await listen("snd-own", null)).status).toBe(401);
    expect((await listen("snd-own", "wrong-key")).status).toBe(401);
    expect((await listen("snd-other", KEY)).status).toBe(401);
    expect((await listen("snd-missing", ADMIN_KEY)).status).toBe(404);
  });

  it("登録・位置の変更・削除は管理者キーだけ", async () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      expect((await call("/api/sound", KEY, { method })).status).toBe(401);
      expect((await call("/api/sound", null, { method })).status).toBe(401);
    }
  });

  it("位置を変えられ、差し替えると初期値に戻り、削除すると無くなる", async () => {
    await put();
    expect((await zero(9800)).status).toBe(200);
    expect((await call("/api/sound", ADMIN_KEY)).headers.get(SOUND_ZERO_HEADER)).toBe("9800");
    for (const bad of [-1, 1.5, 70_000, "10", null]) expect((await zero(bad)).status).toBe(400);
    await put();
    expect((await call("/api/sound", ADMIN_KEY)).headers.get(SOUND_ZERO_HEADER)).toBe(
      String(defaultSoundZeroMs("countdown10")),
    );
    expect((await call("/api/sound", ADMIN_KEY, { method: "DELETE" })).status).toBe(200);
    expect((await call("/api/sound", ADMIN_KEY)).status).toBe(404);
    expect((await zero(9800)).status).toBe(404);
  });

  it("種類ごとに登録し、登録してある種類を返す", async () => {
    await create("snd-kinds");
    const list = async (path: string) => ((await (await call(path, ADMIN_KEY)).json()) as { sounds: string[] }).sounds;
    const of = (kind: string, init: RequestInit = {}) => call(`/api/sound?kind=${kind}`, ADMIN_KEY, init);
    for (const kind of ["countdown10", "countdown15", "countdown20", "question", "counts", "answer", "orderAnswer"]) {
      await of(kind, { method: "DELETE" });
    }
    expect(await list("/api/sounds")).toEqual([]);
    for (const kind of ["orderAnswer", "answer", "countdown15", "countdown10"]) {
      expect((await of(kind, { method: "PUT", body: MP3 })).status).toBe(200);
    }
    expect(await list("/api/events/snd-kinds/sounds")).toEqual(["countdown10", "countdown15", "answer", "orderAnswer"]);
    expect((await of("countdown15")).headers.get(SOUND_ZERO_HEADER)).toBe("15050");
    expect((await call("/api/events/snd-kinds/sound?kind=answer", ADMIN_KEY)).status).toBe(200);
    expect((await call("/api/events/snd-kinds/sound?kind=counts", ADMIN_KEY)).status).toBe(404);
    const patch = { method: "PATCH", body: JSON.stringify({ zeroMs: 14_000 }) };
    expect((await of("countdown15", patch)).status).toBe(200);
    expect((await of("countdown15")).headers.get(SOUND_ZERO_HEADER)).toBe("14000");
    expect((await of("countdown10")).headers.get(SOUND_ZERO_HEADER)).toBe("10050");
    // 出来事の音には開始時刻が無い
    expect((await of("answer", patch)).status).toBe(400);
    expect((await of("unknown")).status).toBe(400);
    expect((await call("/api/sounds", null)).status).toBe(401);
    expect((await call("/api/events/snd-kinds/sounds", null)).status).toBe(401);
  });

  it("MP3でないものは登録しない", async () => {
    expect((await put(ADMIN_KEY, new TextEncoder().encode("hello"))).status).toBe(400);
  });

  it("上限ちょうどの大きさまで登録でき、超えると断る", async () => {
    const data = new Uint8Array(MAX_SOUND_BYTES + 1);
    data.set(MP3);
    expect((await put(ADMIN_KEY, data.subarray(0, MAX_SOUND_BYTES))).status).toBe(200);
    expect((await (await call("/api/sound", ADMIN_KEY)).arrayBuffer()).byteLength).toBe(MAX_SOUND_BYTES);
    expect((await put(ADMIN_KEY, data)).status).toBe(413);
  });
});

describe("効果音の登録への応答の文言", () => {
  it("サーバーの文言はそのまま、JSONでない応答は状態コードを添える", () => {
    expect(soundChangeResult(200, '{"ok":true}')).toEqual({ ok: true });
    expect(soundChangeResult(400, '{"ok":false,"error":"MP3のファイルを選んでください"}')).toEqual({
      ok: false,
      error: "MP3のファイルを選んでください",
    });
    expect(soundChangeResult(413, "<html>Payload Too Large</html>")).toEqual({
      ok: false,
      error: "ファイルが大きすぎます（1.5MBまで）",
    });
    expect(soundChangeResult(502, "<html>Bad Gateway</html>")).toEqual({
      ok: false,
      error: "サーバーが受け付けませんでした（502）。もう一度お試しください",
    });
  });
});

describe("鳴らす条件と位置", () => {
  const question = (seconds: number) =>
    ({ round: 3, seconds, remainingMs: 7000 }) as never;

  it("制限時間が10・15・20秒の出題中だけカウントダウンを鳴らす（同点決勝を含む）", () => {
    const cue = { round: 3, remainingMs: 7000, seconds: 10 };
    expect(cueOf({ phase: "question", question: question(10), tiebreak: null })).toEqual(cue);
    expect(cueOf({ phase: "question", question: null, tiebreak: question(10) })).toEqual(cue);
    expect(cueOf({ phase: "question", question: question(15), tiebreak: null })).toEqual({ ...cue, seconds: 15 });
    expect(cueOf({ phase: "question", question: question(20), tiebreak: null })).toEqual({ ...cue, seconds: 20 });
    expect(cueOf({ phase: "question", question: question(12), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "question", question: null, tiebreak: question(30) })).toBeNull();
    expect(cueOf({ phase: "closed", question: question(10), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "reveal", question: question(10), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "idle", question: null, tiebreak: null })).toBeNull();
  });

  it("猶予時間のあいだに状態が何度届いても鳴らし直さない", () => {
    const playing = { round: 3, deadline: 20_000 };
    const at = (remainingMs: number, round = 3) => ({ round, remainingMs, seconds: 10 });
    expect(soundAction(null, at(10_000), 10_000)).toBe("start");
    expect(soundAction(playing, at(5_100), 15_000)).toBe("keep");
    expect(soundAction(playing, at(6_000), 15_000)).toBe("start");
    expect(soundAction(playing, at(5_000, 4), 15_000)).toBe("start");
    expect(soundAction(playing, at(0), 20_500)).toBe("keep");
    expect(soundAction(playing, at(0), 27_000)).toBe("keep");
    // 猶予時間に入ってから「音を出す」を押した・読み込み直した
    expect(soundAction(null, at(0), 22_000)).toBe("stop");
    expect(soundAction(playing, null, 15_000)).toBe("stop");
  });

  it("残りが0になる瞬間に、「0秒になる位置」が来るように鳴らす", () => {
    expect(playback(10_000, 10_050, 11_100)).toEqual({ delay: 0, offset: 0.05 });
    expect(playback(4_000, 10_050, 11_100)).toEqual({ delay: 0, offset: 6.05 });
    // 音の頭より前なら待つ
    expect(playback(10_000, 9_800, 11_100)).toEqual({ delay: 0.2, offset: 0 });
    // 出力の遅れの分だけ先を鳴らす
    expect(playback(4_000, 10_050, 11_100, 100)).toEqual({ delay: 0, offset: 6.15 });
    // 鳴り終わった後に開いたときは鳴らさない
    expect(playback(0, 11_100, 11_100)).toBeNull();
  });
});

describe("出来事の音", () => {
  const scene = (phase: Scene["phase"], more: Partial<Scene> = {}): Scene => ({
    phase,
    round: phase === "idle" || phase === "ranking" ? null : 3,
    tiebreak: false,
    seconds: null,
    standby: null,
    highlightInMs: null,
    ...more,
  });
  const kinds = (previous: Scene | null, next: Scene) => momentsBetween(previous, next).map((m) => m.kind);
  const standby = scene("idle", { standby: 2 });
  const closed = scene("closed");

  it("問題だけを出したときと、同点決勝を出したときに出題の音を鳴らす", () => {
    expect(kinds(scene("idle"), standby)).toEqual(["question"]);
    expect(kinds(standby, standby)).toEqual([]);
    expect(kinds(standby, scene("question"))).toEqual([]);
    expect(kinds(scene("idle"), scene("question", { tiebreak: true }))).toEqual(["question"]);
    expect(kinds(null, standby)).toEqual([]);
  });

  it("人数はすぐ、正解は強調する時刻に鳴らす", () => {
    expect(momentsBetween(closed, scene("reveal", { highlightInMs: 4500 }))).toEqual([
      { kind: "counts", delayMs: 0 },
      { kind: "answer", delayMs: 4500 },
    ]);
    expect(kinds(scene("reveal", { highlightInMs: 4500 }), scene("reveal", { highlightInMs: 3000 }))).toEqual([]);
    // 司会の操作を待つ大会
    expect(kinds(closed, scene("reveal"))).toEqual(["counts"]);
    expect(kinds(scene("reveal"), scene("reveal", { highlightInMs: 0 }))).toEqual(["answer"]);
    // 同点決勝は人数の画面が無い
    const tiebreak = { tiebreak: true, highlightInMs: 4500 };
    expect(kinds(scene("closed", { tiebreak: true }), scene("reveal", tiebreak))).toEqual(["answer"]);
  });

  it("開き直したときと「直前の画面に戻る」では、過ぎた音を鳴らさない", () => {
    const shown = scene("reveal", { highlightInMs: 0 });
    expect(kinds(null, shown)).toEqual([]);
    expect(kinds(scene("ranking"), shown)).toEqual([]);
    expect(kinds(null, scene("reveal", { highlightInMs: 2000 }))).toEqual(["answer"]);
  });
});

describe("数え始める前の「ため」", () => {
  it("10秒の問題だけに置き、出題した瞬間は音の頭が欠けない", () => {
    expect(leadMs(10)).toBe(500);
    expect(leadMs(15)).toBe(0);
    // 出力の遅れがあっても、待ってから頭（offset 0）を鳴らす
    expect(playback(10_000 + leadMs(10), defaultSoundZeroMs("countdown10"), 11_100, 200)).toEqual({ delay: 0.25, offset: 0 });
  });

  it("「ため」の間も、残り秒数は制限時間より大きくしない", () => {
    expect(timerView(10_500, 10).number).toBe(10);
    expect(timerView(9_001, 10).number).toBe(10);
    expect(timerView(9_000, 10).number).toBe(9);
  });

  it("サーバーの残り時間は、10秒の問題だけ「ため」の分長い", async () => {
    await setup("snd-lead");
    await run("snd-lead", { type: "open", number: 1 });
    const ten = (await state("snd-lead", "screen")) as ScreenState;
    expect(ten.question!.remainingMs).toBeGreaterThan(10_000);
    expect(ten.question!.remainingMs).toBeLessThanOrEqual(10_500);
    await run("snd-lead", { type: "close" }, { type: "reveal" }, { type: "open", number: 2 });
    const twenty = (await state("snd-lead", "screen")) as ScreenState;
    expect(twenty.question!.remainingMs).toBeLessThanOrEqual(20_000);
  });
});

describe("画面との合わせ方", () => {
  it("150ミリ秒までの揺れは、数字も音も合わせ直さない", () => {
    expect(holdsDeadline(20_000, 5_150, 15_000)).toBe(true);
    expect(holdsDeadline(20_000, 4_850, 15_000)).toBe(true);
    expect(holdsDeadline(20_000, 5_151, 15_000)).toBe(false);
    expect(holdsDeadline(20_000, 4_849, 15_000)).toBe(false);
  });

  it("揺れの間は前の時刻のまま、早めの締め切りはすぐ0にする", () => {
    expect(nextDeadline(null, 10_000, 1_000)).toBe(11_000);
    expect(nextDeadline(11_000, 7_100, 4_000)).toBe(11_000);
    expect(nextDeadline(11_000, 7_500, 4_000)).toBe(11_500);
    expect(nextDeadline(11_000, 0, 4_000)).toBe(4_000);
    expect(nextDeadline(11_000, 0, 10_900)).toBe(10_900);
  });

  it("「0秒になる位置」を、開始時刻の早い・遅いで表す", () => {
    expect(startLabel(10_050, 10)).toEqual({
      value: "0.05秒 早く",
      detail: "画面に「10」が出てから0.45秒後に、音の頭から鳴り始めます",
    });
    expect(startLabel(10_000, 10)).toEqual({ value: "ずらさない", detail: "画面に「10」が出てから0.50秒後に、音の頭から鳴り始めます" });
    expect(startLabel(9_800, 10).value).toBe("0.20秒 遅く");
    expect(startLabel(10_500, 10).detail).toBe("画面に「10」が出るのと同時に、音の頭から鳴り始めます");
    expect(startLabel(10_600, 10).detail).toBe("音の頭0.10秒を飛ばして、画面に「10」が出るのと同時に鳴り始めます");
  });

  it("早くすると「0秒になる位置」は後ろへ動き、保存できる範囲に収める", () => {
    expect(shiftEarlier(10_050, 50)).toBe(10_100);
    expect(shiftEarlier(10_050, -500)).toBe(9_550);
    expect(shiftEarlier(200, -500)).toBe(0);
    expect(shiftEarlier(59_900, 500)).toBe(60_000);
  });
});

describe("効果音の読み込み", () => {
  it("読めない音があっても、ほかの音は使い、読めなかった種類を返す", async () => {
    const { loaded, skipped } = await loadSounds(["countdown10", "question", "answer"], async (kind) => {
      if (kind === "question") throw new Error("decode");
      return kind;
    });
    expect([...loaded.keys()]).toEqual(["countdown10", "answer"]);
    expect(skipped).toEqual(["question"]);
  });

  it("全部読めなければ、使える音は無い", async () => {
    const { loaded, skipped } = await loadSounds(["counts"], () => Promise.reject(new Error("404")));
    expect(loaded.size).toBe(0);
    expect(skipped).toEqual(["counts"]);
  });
});

describe("順番選択の正解の音", () => {
  it("登録が無ければ正解の音で代える。ほかの種類は代えない", () => {
    expect(soundFor(new Map([["answer", "a"], ["orderAnswer", "o"]]), "orderAnswer")).toBe("o");
    expect(soundFor(new Map([["answer", "a"]]), "orderAnswer")).toBe("a");
    expect(soundFor(new Map([["orderAnswer", "o"]]), "answer")).toBeUndefined();
    expect(soundFor(new Map([["answer", "a"]]), "counts")).toBeUndefined();
  });
});
