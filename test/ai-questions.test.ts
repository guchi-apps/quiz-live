import { describe, expect, it } from "vitest";
import { appendAi, emptyDraft, fromConfig, toInput } from "../src/client/admin/editor-model";
import { generateAiQuestions, parseAiRequest, toAiQuestions } from "../src/server/ai-questions";
import { parseConfig } from "../src/shared/config";
import type { AdminState, AiQuestion, AiQuestionsRequest } from "../src/shared/protocol";
import { ADMIN_KEY, config, create, request } from "./helpers";

const ACCESS_KEY = "ai-helper-key";

const send = (eventId: string, key: string, init: { method?: string; body?: unknown } = {}) =>
  request(`/api/events/${eventId}/ai-questions`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${key}` },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const input: AiQuestionsRequest = { theme: "宇宙", count: 3, difficulty: "normal", style: "mixed", avoid: [] };

const good = { q: "太陽系で一番大きな惑星は？", choices: ["土星", "木星", "火星", "金星"], answer: 2, note: "木星です" };

describe("AIで問題を作るAPI", () => {
  it("管理者キーだけが使える。アクセスキーと通行証は401", async () => {
    await create("ai-auth");
    await request("/api/events/ai-auth/access-key", {
      method: "PUT",
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      body: JSON.stringify({ accessKey: ACCESS_KEY }),
    });
    const opened = await request("/api/events/ai-auth/state?role=admin", {
      headers: { Authorization: `Bearer ${ACCESS_KEY}` },
    });
    const { accessPass } = (await opened.json()) as AdminState;
    expect(accessPass).toBeTruthy();

    expect((await send("ai-auth", ACCESS_KEY)).status).toBe(401);
    expect((await send("ai-auth", accessPass!)).status).toBe(401);
    expect((await send("ai-auth", ACCESS_KEY, { method: "POST", body: input })).status).toBe(401);

    const status = await send("ai-auth", ADMIN_KEY);
    expect(status.status).toBe(200);
    // テストではAIのキーを渡していない
    expect(await status.json()).toEqual({ ok: true, configured: false });
  });

  it("作成されていない大会は404、AIのキーが無ければ生成は503", async () => {
    expect((await send("ai-missing", ADMIN_KEY)).status).toBe(404);
    await create("ai-nokey");
    const response = await send("ai-nokey", ADMIN_KEY, { method: "POST", body: input });
    expect(response.status).toBe(503);
  });
});

describe("AIへの要求の検査", () => {
  it("テーマ・問題数・難しさ・形式を確かめる", () => {
    expect(parseAiRequest({ ...input, theme: "  宇宙  " })).toMatchObject({ theme: "宇宙", count: 3 });
    expect(parseAiRequest({ ...input, theme: " " })).toBeNull();
    expect(parseAiRequest({ ...input, theme: "あ".repeat(101) })).toBeNull();
    expect(parseAiRequest({ ...input, count: 0 })).toBeNull();
    expect(parseAiRequest({ ...input, count: 11 })).toBeNull();
    expect(parseAiRequest({ ...input, count: 2.5 })).toBeNull();
    expect(parseAiRequest({ ...input, difficulty: "nightmare" })).toBeNull();
    expect(parseAiRequest({ ...input, style: "free" })).toBeNull();
    expect(parseAiRequest(null)).toBeNull();
  });

  it("重ならないように伝える問題文は、空を除いて短く切る", () => {
    const parsed = parseAiRequest({ ...input, avoid: ["", "あ".repeat(300), 3, "既存"] });
    expect(parsed?.avoid).toEqual(["あ".repeat(100), "既存"]);
  });
});

describe("AIの出力の検査", () => {
  it("設定の保存で断られる問題は捨てる", () => {
    const output = {
      questions: [
        good,
        { ...good, q: "" },
        { ...good, q: "選択肢が1つ", choices: ["あ"], answer: 1 },
        { ...good, q: "正解が範囲外", answer: 5 },
        { ...good, q: "同じ選択肢", choices: ["あ", "あ"], answer: 1 },
        { ...good, q: "長い選択肢", choices: ["あ".repeat(101), "い"], answer: 1 },
        good,
        { q: "地球は丸い", choices: ["〇", "×"], answer: 1, note: "" },
      ],
    };
    const questions = toAiQuestions(output, { ...input, count: 10 });
    expect(questions).toEqual([
      { ...good },
      { q: "地球は丸い", choices: ["〇", "×"], answer: 1, note: null },
    ]);
    // 候補はそのまま設定として保存できる
    const result = parseConfig({ title: "t", questions: questions.map(({ note, ...rest }) => ({ ...rest, note })) });
    expect(result.ok).toBe(true);
  });

  it("形式の指定に合わない問題と、頼んだ数を超えた分は捨てる", () => {
    const marks = { q: "〇×", choices: ["〇", "×"], answer: 2, note: "" };
    expect(toAiQuestions({ questions: [good, marks] }, { ...input, style: "marks" })).toEqual([{ ...marks, note: null }]);
    expect(toAiQuestions({ questions: [good, marks] }, { ...input, style: "choice4" })).toEqual([good]);
    const many = Array.from({ length: 5 }, (_, i) => ({ ...good, q: `問${i}` }));
    expect(toAiQuestions({ questions: many }, { ...input, count: 3 })).toHaveLength(3);
    expect(toAiQuestions("壊れた出力", input)).toEqual([]);
  });
});

describe("Claude APIの呼び出し", () => {
  const message = (overrides: Record<string, unknown>) => ({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-6",
    content: [],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
    ...overrides,
  });
  const stub = (status: number, body: unknown, seen: unknown[] = []): typeof fetch =>
    (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

  it("構造化出力で受けた問題を返す", async () => {
    const seen: Record<string, unknown>[] = [];
    const questions: AiQuestion[] = [{ q: "地球は丸い", choices: ["〇", "×"], answer: 1, note: "丸いです" }];
    const result = await generateAiQuestions(
      "test-key",
      { ...input, avoid: ["既存の問題"] },
      { fetch: stub(200, message({ content: [{ type: "text", text: JSON.stringify({ questions }) }] }), seen) },
    );
    expect(result).toEqual({ ok: true, questions });
    expect(seen[0]).toMatchObject({
      model: "claude-opus-5-6",
      output_config: { effort: "medium", format: { type: "json_schema" } },
    });
    expect(JSON.stringify(seen[0])).toContain("既存の問題");
  });

  it("断られた・切れた・キーが通らないときは、理由を返す", async () => {
    const refused = await generateAiQuestions("k", input, { fetch: stub(200, message({ stop_reason: "refusal" })) });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("テーマを変えて") });

    const cut = await generateAiQuestions("k", input, {
      fetch: stub(200, message({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"questions":[' }] })),
    });
    expect(cut).toMatchObject({ ok: false, error: expect.stringContaining("途中で切れました") });

    // 中身が正しいJSONでも、形を保証できないので使わない
    const unenforced = await generateAiQuestions("k", input, {
      fetch: stub(
        200,
        message({
          stop_reason: "schema_enforcement_failed",
          content: [{ type: "text", text: JSON.stringify({ questions: [good] }) }],
        }),
      ),
    });
    expect(unenforced).toMatchObject({ ok: false, error: expect.stringContaining("決まった形になりませんでした") });

    const denied = await generateAiQuestions("k", input, {
      fetch: stub(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
    });
    expect(denied).toMatchObject({ ok: false, error: expect.stringContaining("AIの設定に問題があるため使えません") });

    const empty = await generateAiQuestions("k", input, {
      fetch: stub(200, message({ content: [{ type: "text", text: '{"questions":[]}' }] })),
    });
    expect(empty).toMatchObject({ ok: false, error: expect.stringContaining("使える問題ができませんでした") });
  });
});

describe("AIの問題を下書きへ足す", () => {
  const picked: AiQuestion[] = [{ q: "地球は丸い", choices: ["〇", "×"], answer: 1, note: null }];

  it("新しい大会の空の第1問は置き換え、保存する設定に印を含めない", () => {
    const draft = emptyDraft();
    draft.title = "大会";
    const added = appendAi(draft, picked);
    expect(draft.questions).toHaveLength(1);
    expect(added[0]).toMatchObject({ q: "地球は丸い", answer: 1, ai: true, note: "" });
    const body = toInput(draft) as { questions: Record<string, unknown>[] };
    expect(body.questions[0]).not.toHaveProperty("ai");
    expect(parseConfig(body).ok).toBe(true);
  });

  it("入力済みの問題は残して、後ろへ足す", () => {
    const draft = fromConfig((parseConfig(config()) as { ok: true; config: never }).config);
    appendAi(draft, picked);
    expect(draft.questions.map((question) => question.q)).toEqual(["1問目", "2問目", "地球は丸い"]);
  });
});
