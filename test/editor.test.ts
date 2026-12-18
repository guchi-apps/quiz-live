import { describe, expect, it } from "vitest";
import {
  draftKey,
  draftStatus,
  emptyDraft,
  fieldErrors,
  fromConfig,
  newTeam,
  partOf,
  pathPart,
  readDraft,
  savedText,
  secondsChoice,
  toInput,
  writeDraft,
} from "../src/client/admin/editor-model";
import { parseConfig, type EventConfig } from "../src/shared/config";
import type { ConfigResponse } from "../src/shared/protocol";
import sample from "../events/sample.json";
import { ADMIN_KEY, config, create, request, run, setup, stubOf, upload } from "./helpers";

const parsed = (input: unknown): EventConfig => {
  const result = parseConfig(input);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.config;
};

const memory = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
};

describe("入力ページの画面の分け方", () => {
  it("URLの`part`で、問題と設定のどちらを出すかを決める", () => {
    expect(partOf("?event=abc&part=questions")).toBe("questions");
    expect(partOf("?event=abc&part=settings")).toBe("settings");
    expect(partOf("?event=abc")).toBe("all");
    expect(partOf("?event=abc&part=other")).toBe("all");
  });

  it("誤りの場所から、直す画面が決まる", () => {
    for (const path of ["questions", "questions[3].choices[2]", "questions[1].cut.value", "tiebreakQuestions[2].answer"]) {
      expect(pathPart(path), path).toBe("questions");
    }
    for (const path of ["title", "mode", "teams[1].name", "teamScoring", "graceSeconds", "tiebreak.upToRank"]) {
      expect(pathPart(path), path).toBe("settings");
    }
  });
});

describe("入力ページの下書き", () => {
  it("保存済みの設定を欄に直して、同じ内容で保存できる", () => {
    for (const saved of [parsed(sample), parsed(config({ tiebreak: { type: "none" } }))]) {
      expect(parsed(toInput(fromConfig(saved)))).toEqual(saved);
    }
  });

  it("初期値と同じ制限時間は空欄にして、初期値の変更に追従する", () => {
    const draft = fromConfig(parsed(config()));
    expect(draft.questions.map((question) => question.seconds)).toEqual(["", "20"]);
    draft.defaultSeconds = "１５";
    expect(parsed(toInput(draft)).questions.map((question) => question.seconds)).toEqual([15, 20]);
  });

  it("新しい大会の猶予時間は2秒", () => {
    expect(emptyDraft().graceSeconds).toBe("2");
  });

  it("10・15・20秒以外の初期値は10秒にし、従っていた問題の秒数は変えない", () => {
    const saved = parsed(config({ defaultSeconds: 30 }));
    const draft = fromConfig(saved);
    expect(draft.defaultSeconds).toBe("10");
    expect(parsed(toInput(draft)).questions).toEqual(saved.questions);

    const storage = memory();
    const old = { ...emptyDraft(), defaultSeconds: "45" };
    storage.setItem(draftKey("abc"), JSON.stringify({ base: "null", draft: old }));
    const restored = readDraft(storage, "abc")?.draft;
    expect(restored?.defaultSeconds).toBe("10");
    expect(restored?.questions[0]?.seconds).toBe("45");
  });

  it("秒数の欄の選び方は、値と「カスタム」を選んだかで決まる", () => {
    expect(secondsChoice("")).toBe("default");
    expect(secondsChoice("１５")).toBe("15");
    expect(secondsChoice("30")).toBe("custom");
    expect(secondsChoice("10", true)).toBe("custom");
  });

  it("前の版で保存した設定は、無い項目を初期値にする", () => {
    const saved = parsed(config());
    const old = structuredClone(saved) as unknown as {
      revealDelaySeconds?: number;
      tiebreakQuestions: { seconds?: number }[];
    };
    delete old.revealDelaySeconds;
    for (const question of old.tiebreakQuestions) delete question.seconds;
    const draft = fromConfig(old as unknown as EventConfig);
    expect(draft.revealDelaySeconds).toBe("3");
    expect(draft.tiebreakQuestions[0]?.seconds).toBe("");
    expect(parsed(toInput(draft))).toEqual(saved);
  });

  it("何も入力していない欄の誤りを、項目の名前で示す", () => {
    const draft = emptyDraft();
    draft.tiebreakQuestions.push({ q: "高さは？", answer: "", unit: "", seconds: "abc" });
    const result = parseConfig(toInput(draft));
    expect(result.ok).toBe(false);
    const errors = fieldErrors(result.ok ? [] : result.errors);
    expect(errors[0]?.label).toBe("大会名");
    expect(errors.map(({ label }) => label)).toEqual(
      expect.arrayContaining([
        "大会名",
        "第1問の問題文",
        "第1問の選択肢1",
        "第1問の正解",
        "同点決勝1の正解",
        "同点決勝1の制限時間",
      ]),
    );
    expect(errors.find(({ path }) => path === "questions[1].answer")?.message).toBe("正解を選んでください");
  });

  it("誤りは画面の順（基本・進行の設定・チーム・問題）に並べる", () => {
    const errors = fieldErrors([
      "questions[1].q: 1〜500文字の文字列にしてください",
      "teams: 2〜50件の配列にしてください",
      "graceSeconds: 0〜120の整数にしてください",
      "title: 1〜100文字の文字列にしてください",
    ]);
    expect(errors.map(({ label }) => label)).toEqual(["大会名", "締め切りの猶予時間", "チーム", "第1問の問題文"]);
  });

  it("正解の強調は下書きと行き来でき、前の版の下書きは自動にする", () => {
    const draft = { ...emptyDraft(), revealHighlight: "manual" as const };
    expect(toInput(draft).revealHighlight).toBe("manual");
    expect(JSON.stringify(toInput(emptyDraft()))).not.toContain("revealHighlight");
    const storage = new Map<string, string>();
    const store = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    };
    const old: Record<string, unknown> = { ...emptyDraft() };
    delete old.revealHighlight;
    store.setItem("quiz-live:draft:abc", JSON.stringify({ base: "null", draft: old }));
    expect(readDraft(store, "abc")?.draft.revealHighlight).toBe("auto");
  });

  it("同点の決め方が無い前の版の下書きは、数値の予想にする", () => {
    const old: Record<string, unknown> = { ...emptyDraft() };
    delete old.tiebreakBy;
    const stored = JSON.stringify({ base: "null", draft: old });
    const store = { getItem: () => stored, setItem: () => {}, removeItem: () => {} };
    expect(readDraft(store, "abc")?.draft.tiebreakBy).toBe("numeric");
  });

  it("チームコードは形式に合い、重ならない。個人戦ではチームを送らない", () => {
    const first = newTeam([]);
    const second = newTeam([first]);
    expect(first.code).toMatch(/^[a-z0-9]{6}$/);
    expect(second.code).not.toBe(first.code);
    expect(second.color).not.toBe(first.color);
    expect(toInput({ ...emptyDraft(), teams: [first] }).teams).toEqual([]);
  });

  it("チーム名は、使っていない最小の番号で入る", () => {
    const first = newTeam([]);
    const second = newTeam([first]);
    expect([first.name, second.name]).toEqual(["チーム1", "チーム2"]);
    expect(newTeam([second]).name).toBe("チーム1");
    expect(newTeam([{ ...first, name: "赤組" }, second]).name).toBe("チーム1");
    expect(newTeam([first, { ...second, name: "" }]).name).toBe("チーム2");
  });

  it("画面に無い項目は、そのまま残して送る", () => {
    const saved = { ...parsed(config()), later: 1 } as EventConfig;
    (saved.questions[0] as unknown as Record<string, unknown>).image = "a.png";
    const input = toInput(fromConfig(saved)) as { later: number; questions: { image: string }[] };
    expect(input.later).toBe(1);
    expect(input.questions[0]!.image).toBe("a.png");
  });

  it("保存済みの設定が変わっていたら、自動では復元しない", () => {
    const saved = parsed(config());
    const draft = { ...fromConfig(saved), title: "直しかけ" };
    const stored = { base: savedText(saved), draft };
    expect(draftStatus(null, saved)).toBe("none");
    expect(draftStatus(stored, saved)).toBe("restore");
    expect(draftStatus(stored, parsed(config({ title: "別の端末で保存" })))).toBe("conflict");
    expect(draftStatus(stored, null)).toBe("conflict");
    expect(draftStatus({ base: "null", draft: fromConfig(saved) }, saved)).toBe("none");
  });

  it("前の版で端末に残した下書きは、項目の順や無い項目で競合にしない", () => {
    const saved = parsed(config());
    const { teamJoin, screenQr, ...old } = saved;
    const storage = memory();
    const draft = { ...fromConfig(saved), title: "直しかけ" };
    writeDraft(storage, "abc", { base: JSON.stringify(old), draft });
    expect(draftStatus(readDraft(storage, "abc"), saved)).toBe("restore");
  });

  it("端末に残して読み戻せる。壊れた内容は使わない", () => {
    const storage = memory();
    expect(writeDraft(storage, "abc", { base: "null", draft: emptyDraft() })).toBe(true);
    expect(readDraft(storage, "abc")?.draft).toEqual(emptyDraft());
    expect(readDraft(storage, "other")).toBeNull();
    storage.setItem(draftKey("abc"), "{");
    expect(readDraft(storage, "abc")).toBeNull();
    expect(writeDraft(null, "abc", null)).toBe(false);
  });
});

describe("保存済みの設定の取得", () => {
  const get = (eventId: string, key = ADMIN_KEY) =>
    request(`/api/events/${eventId}/config`, { headers: { Authorization: `Bearer ${key}` } });
  const body = async (eventId: string) => (await get(eventId)).json<ConfigResponse>();

  it("読み込む前は空で、読み込むと正解を含めて返す", async () => {
    await create("get-config");
    expect(await body("get-config")).toEqual({ ok: true, config: null, blocked: null });
    await upload("get-config", config());
    expect((await body("get-config")).config).toEqual(parsed(config()));
  });

  it("保存した後に取得した設定は、画面が持つ保存済みの内容と一致する", async () => {
    await upload("get-config-same", config());
    expect(savedText((await body("get-config-same")).config)).toBe(savedText(parsed(config())));
  });

  it("キーが無い・違う場合は返さず、アクセスキーでは返す", async () => {
    await upload("get-config-auth", config());
    expect((await request("/api/events/get-config-auth/config")).status).toBe(401);
    expect((await get("get-config-auth", "wrong-key-123")).status).toBe(401);
    await stubOf("get-config-auth").setAccessKey("helper-key-1");
    expect((await get("get-config-auth", "helper-key-1")).status).toBe(200);
  });

  it("作成していない大会は404", async () => {
    expect((await get("get-config-none")).status).toBe(404);
  });

  it("出題中と回答が残っている間は、保存できない理由を添える", async () => {
    const participantId = await setup("get-config-blocked");
    await run("get-config-blocked", { type: "open" });
    expect((await body("get-config-blocked")).blocked).toContain("待機中");
    await stubOf("get-config-blocked").answer(participantId, { answerId: "a1", round: 1, choice: 1 });
    await run("get-config-blocked", { type: "idle" });
    expect((await body("get-config-blocked")).blocked).toContain("回答が残っています");
    expect((await upload("get-config-blocked", config())).status).toBe(409);
  });
});
