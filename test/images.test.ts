import { describe, expect, it } from "vitest";
import {
  addChoice,
  clearImages,
  fieldErrors,
  fitSize,
  fromConfig,
  hasImages,
  newQuestion,
  removeChoice,
  setImage,
  toInput,
} from "../src/client/admin/editor-model";
import { choiceSymbols } from "../src/client/common/choices";
import { parseConfig, type EventConfig } from "../src/shared/config";
import { MAX_IMAGE_BYTES, type AdminState, type ImageUploadResult, type PlayerState } from "../src/shared/protocol";
import { ADMIN_KEY, config, create, request, run, state, upload } from "./helpers";

const ID = "0123456789abcdef0123456789abcdef";

const jpeg = (size = 100) => {
  const data = new Uint8Array(size);
  data.set([0xff, 0xd8, 0xff]);
  return data;
};

const post = (eventId: string, body: BodyInit, key: string | null = ADMIN_KEY) =>
  request(`/api/events/${eventId}/images`, {
    method: "POST",
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    body,
  });

async function addImage(eventId: string) {
  await create(eventId);
  const response = await post(eventId, jpeg());
  expect(response.status).toBe(201);
  const result = (await response.json()) as ImageUploadResult;
  if (!result.ok) throw new Error(result.error);
  return result.id;
}

const picture = (images: (string | null)[], choices = ["", "文字"]) =>
  config({ questions: [{ q: "どれ？", choices, images, answer: 1 }] });

const parsed = (input: unknown): EventConfig => {
  const result = parseConfig(input);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.config;
};

const errorsOf = (input: unknown) => {
  const result = parseConfig(input);
  return result.ok ? [] : result.errors;
};

describe("画像の設定の形式", () => {
  it("画像のある選択肢だけ、文字を空欄にできる", () => {
    expect(parsed(picture([ID, null], [" ", "文字"])).questions[0]).toMatchObject({
      choices: ["", "文字"],
      images: [ID, null],
    });
    expect(errorsOf(picture([ID, null], ["", ""]))).toEqual([
      "questions[1].choices[2]: 1〜100文字の文字列にしてください",
    ]);
    expect(fieldErrors(errorsOf(picture([ID, null], ["", ""])))[0]?.message).toContain("画像を追加");
  });

  it("画像が1枚も無い問題には、項目を付けない", () => {
    expect(parsed(picture([null, null], ["あ", "い"])).questions[0]).not.toHaveProperty("images");
  });

  it("数の合わない並びと、形の違うIDは断る", () => {
    expect(errorsOf(picture([ID], ["あ", "い"]))).toEqual([
      "questions[1].images: 選択肢と同じ数の配列にしてください",
    ]);
    expect(errorsOf(picture(["../x", null], ["あ", "い"]))).toEqual([
      "questions[1].images[1]: 画像IDが正しくありません",
    ]);
  });
});

describe("入力ページの画像の下書き", () => {
  it("選択肢を削除・追加しても、画像と正解がずれない", () => {
    const question = newQuestion(["あ", "い", "う"]);
    question.answer = 3;
    setImage(question, 2, ID);
    removeChoice(question, 0);
    expect(question).toMatchObject({ choices: ["い", "う"], images: [null, ID], answer: 2 });
    addChoice(question);
    expect(question.images).toEqual([null, ID, null]);
    removeChoice(question, 1);
    expect(question).not.toHaveProperty("images");
  });

  it("画像を外すと、保存済みと同じ形に戻る", () => {
    const saved = parsed(config());
    const draft = fromConfig(saved);
    const before = JSON.stringify(draft);
    setImage(draft.questions[0]!, 1, ID);
    expect(parsed(toInput(draft)).questions[0]?.images).toEqual([null, ID, null, null]);
    setImage(draft.questions[0]!, 1, null);
    expect(JSON.stringify(draft)).toBe(before);
  });

  it("画像をまとめて外すと、保存済みと同じ形に戻る", () => {
    const draft = fromConfig(parsed(config()));
    const before = JSON.stringify(draft);
    const question = draft.questions[0]!;
    expect(hasImages(question)).toBe(false);
    setImage(question, 0, ID);
    setImage(question, 2, ID);
    expect(hasImages(question)).toBe(true);
    clearImages(question);
    expect(hasImages(question)).toBe(false);
    expect(JSON.stringify(draft)).toBe(before);
  });

  it("画像のある〇×は、記号を1・2にして文字も出す", () => {
    expect(choiceSymbols(["〇", "×"], [ID, null])).toEqual({ symbols: ["1", "2"], marksOnly: false });
  });

  it("縦横の比を保って縮小し、拡大はしない", () => {
    expect(fitSize(4000, 3000, 640)).toEqual({ width: 640, height: 480 });
    expect(fitSize(300, 900, 640)).toEqual({ width: 213, height: 640 });
    expect(fitSize(100, 50, 640)).toEqual({ width: 100, height: 50 });
  });
});

describe("画像の保存と配信", () => {
  it("保存した画像を、キー無しで長くキャッシュできる形で返す", async () => {
    const id = await addImage("img-serve");
    const response = await request(`/api/events/img-serve/images/${id}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(response.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg());
    // 別の大会からは読めない
    await create("img-other");
    expect((await request(`/api/events/img-other/images/${id}`)).status).toBe(404);
  });

  it("キー無し・JPEG以外・大きすぎる画像は保存しない", async () => {
    await create("img-deny");
    expect((await post("img-deny", jpeg(), null)).status).toBe(401);
    expect((await post("img-deny", "<svg/>")).status).toBe(400);
    expect((await post("img-deny", new Uint8Array(0))).status).toBe(400);
    expect((await post("img-deny", jpeg(MAX_IMAGE_BYTES + 1))).status).toBeGreaterThanOrEqual(400);
    expect((await post("img-none", jpeg())).status).toBe(404);
  });

  it("この大会に無い画像を指す設定は、保存を断る", async () => {
    const id = await addImage("img-a");
    expect((await upload("img-a", picture([id, null]))).status).toBe(200);
    const response = await upload("img-b", picture([id, null]));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { details: string[] }).details[0]).toMatch(
      /^questions\[1\]\.choices\[1\]: /,
    );
  });

  it("画像IDは出題してから送り、データの削除で画像も消す", async () => {
    const id = await addImage("img-flow");
    expect((await upload("img-flow", picture([id, null]))).status).toBe(200);
    expect((await state<PlayerState>("img-flow", "player")).question).toBeNull();
    expect((await state<AdminState>("img-flow", "admin")).questions[0]?.images).toEqual([id, null]);
    await run("img-flow", { type: "open" });
    expect((await state<PlayerState>("img-flow", "player")).question?.images).toEqual([id, null]);

    const csv = await request("/api/events/img-flow/export?kind=answers", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(await csv.text()).toContain("正解: 1（画像）");

    const removed = await request("/api/events/img-flow/data", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(removed.status).toBe(200);
    expect((await request(`/api/events/img-flow/images/${id}`)).status).toBe(404);
  });
});
