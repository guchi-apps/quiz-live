import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { usageEntries } from "../src/server/ai-usage";
import { generateAiQuestions } from "../src/server/ai-questions";
import { ADMIN_KEY, request } from "./helpers";

const OPS_TOKEN = "test-ops-token";
const HOUR = 60 * 60 * 1000;

const get = (token?: string) =>
  request("/api/ai-usage", { headers: token ? { Authorization: `Bearer ${token}` } : {} });

const entry = (model: string, n: number) => ({
  model,
  inputTokens: n,
  outputTokens: n * 2,
  cacheReadTokens: n * 3,
  cacheWriteTokens: n * 4,
});
const totals = (calls: number, n: number) => ({
  calls,
  inputTokens: n,
  outputTokens: n * 2,
  cacheReadTokens: n * 3,
  cacheWriteTokens: n * 4,
});

describe("AIの使用量API", () => {
  it("OPS_API_TOKENだけが読める", async () => {
    expect((await get()).status).toBe(401);
    expect((await get("wrong")).status).toBe(401);
    expect((await get(ADMIN_KEY)).status).toBe(401);
    const response = await get(OPS_TOKEN);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("機能×モデルごとに24時間と7日間を集計し、7日を過ぎた記録は含めない", async () => {
    const registry = env.EVENT_REGISTRY.getByName("all");
    const now = Date.now();
    // 古い順に記録する（記録のたびに、その時点で7日を過ぎた分を消す）
    await registry.recordAiUsage("機能", [entry("model-a", 1000)], now - 8 * 24 * HOUR);
    await registry.recordAiUsage("機能", [entry("model-b", 5)], now - 48 * HOUR);
    await registry.recordAiUsage("機能", [entry("model-a", 10)], now - 25 * HOUR);
    await registry.recordAiUsage("機能", [entry("model-a", 1)], now - HOUR);

    expect(await (await get(OPS_TOKEN)).json()).toEqual({
      features: [
        { label: "機能", model: "model-a", last24h: totals(1, 1), last7d: totals(2, 11) },
        { label: "機能", model: "model-b", last24h: totals(0, 0), last7d: totals(1, 5) },
      ],
    });
  });
});

describe("Claude APIの使用量の読み取り", () => {
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: null };

  it("応答のusageを1件にする", () => {
    expect(usageEntries({ model: "model-a", usage })).toEqual([
      { model: "model-a", inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);
  });

  it("別のモデルで続けたときは、モデルごとに数える", () => {
    const iterations = [
      { model: "model-a", input_tokens: 1, output_tokens: 0 },
      { model: "model-b", input_tokens: 10, output_tokens: 20 },
    ];
    expect(usageEntries({ model: "model-b", usage: { ...usage, iterations } })).toMatchObject([
      { model: "model-a", inputTokens: 1, outputTokens: 0 },
      { model: "model-b", inputTokens: 10, outputTokens: 20 },
    ]);
  });

  it("断られた応答でも使用量を伝える", async () => {
    const seen: unknown[] = [];
    const stub = (async () =>
      Response.json({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "model-a",
        content: [],
        stop_reason: "refusal",
        usage: { input_tokens: 10, output_tokens: 20 },
      })) as typeof fetch;
    const input = { theme: "宇宙", count: 1, difficulty: "normal", style: "mixed", avoid: [] } as const;
    const result = await generateAiQuestions("k", { ...input, avoid: [] }, {
      fetch: stub,
      onUsage: (entries) => seen.push(...entries),
    });
    expect(result.ok).toBe(false);
    expect(seen).toMatchObject([{ model: "model-a", inputTokens: 10, outputTokens: 20 }]);
  });
});
