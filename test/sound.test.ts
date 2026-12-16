import { describe, expect, it } from "vitest";
import { startLabel, shiftEarlier } from "../src/client/admin/sound-tuner-model";
import { cueOf, holdsDeadline, nextDeadline, playback, soundAction } from "../src/client/common/sound-model";
import { DEFAULT_SOUND_ZERO_MS, SOUND_ZERO_HEADER } from "../src/shared/protocol";
import { ADMIN_KEY, create, request } from "./helpers";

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
  it("司会用画面を開ける人（管理キー・その大会のアクセスキー）だけが聴ける", async () => {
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
      expect(response.headers.get(SOUND_ZERO_HEADER)).toBe(String(DEFAULT_SOUND_ZERO_MS));
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP3);
    }
    expect((await listen("snd-own", null)).status).toBe(401);
    expect((await listen("snd-own", "wrong-key")).status).toBe(401);
    expect((await listen("snd-other", KEY)).status).toBe(401);
    expect((await listen("snd-missing", ADMIN_KEY)).status).toBe(404);
  });

  it("登録・位置の変更・削除は管理キーだけ", async () => {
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
      String(DEFAULT_SOUND_ZERO_MS),
    );
    expect((await call("/api/sound", ADMIN_KEY, { method: "DELETE" })).status).toBe(200);
    expect((await call("/api/sound", ADMIN_KEY)).status).toBe(404);
    expect((await zero(9800)).status).toBe(404);
  });

  it("MP3でないものは登録しない", async () => {
    expect((await put(ADMIN_KEY, new TextEncoder().encode("hello"))).status).toBe(400);
  });
});

describe("鳴らす条件と位置", () => {
  const question = (seconds: number) =>
    ({ round: 3, seconds, remainingMs: 7000 }) as never;

  it("制限時間が10秒の出題中だけ鳴らす（同点決勝を含む）", () => {
    const cue = { round: 3, remainingMs: 7000 };
    expect(cueOf({ phase: "question", question: question(10), tiebreak: null })).toEqual(cue);
    expect(cueOf({ phase: "question", question: null, tiebreak: question(10) })).toEqual(cue);
    expect(cueOf({ phase: "question", question: question(15), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "question", question: null, tiebreak: question(30) })).toBeNull();
    expect(cueOf({ phase: "closed", question: question(10), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "reveal", question: question(10), tiebreak: null })).toBeNull();
    expect(cueOf({ phase: "idle", question: null, tiebreak: null })).toBeNull();
  });

  it("猶予時間のあいだに状態が何度届いても鳴らし直さない", () => {
    const playing = { round: 3, deadline: 20_000 };
    const at = (remainingMs: number, round = 3) => ({ round, remainingMs });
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
    expect(startLabel(10_050)).toEqual({
      value: "0.05秒 早く",
      detail: "音の頭0.05秒を飛ばして、画面の「10」と同時に鳴り始めます",
    });
    expect(startLabel(10_000)).toEqual({ value: "ずらさない", detail: "画面の「10」と同時に、音の頭から鳴り始めます" });
    expect(startLabel(9_800)).toEqual({
      value: "0.20秒 遅く",
      detail: "画面が「10」になってから0.20秒後に鳴り始めます",
    });
  });

  it("早くすると「0秒になる位置」は後ろへ動き、保存できる範囲に収める", () => {
    expect(shiftEarlier(10_050, 50)).toBe(10_100);
    expect(shiftEarlier(10_050, -500)).toBe(9_550);
    expect(shiftEarlier(200, -500)).toBe(0);
    expect(shiftEarlier(59_900, 500)).toBe(60_000);
  });
});
