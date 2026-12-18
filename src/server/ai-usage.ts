/**
 * AIの使用量の記録の形と、`GET /api/ai-usage`の応答の組み立て。
 * status-hubの「アプリ別のAI利用」が読む。応答の形は1行でも違うと全体が「取得不可」になる
 * （guchi-apps/status-hubのREADME）。返すのは回数とトークン数だけで、テーマや問題文は持たない。
 */

/** 記録を残す期間。7日を過ぎた記録は集計せず、次に記録するときに消す */
export const AI_USAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const AI_USAGE_DAY_MS = 24 * 60 * 60 * 1000;

export const AI_QUESTIONS_FEATURE = "問題の自動作成";

export interface AiUsageTotals {
  calls: number;
  /** キャッシュに載らなかった分だけ（status-hubがキャッシュを足して合計を出す） */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** 1回の呼び出し（モデルを切り替えたときは、モデルごと）の使用量 */
export type AiUsageEntry = Omit<AiUsageTotals, "calls"> & { model: string };

export interface AiUsageReport {
  features: { label: string; model: string; last24h: AiUsageTotals; last7d: AiUsageTotals }[];
}

interface ApiTokens {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * Claude APIの応答を記録の形にする。別のモデルで続けた（server-side fallback）ときは、
 * 上の`usage`は最後のモデルの分だけなので、`usage.iterations`をモデルごとに数える。
 */
export function usageEntries(response: {
  model: string;
  usage: ApiTokens & { iterations?: (ApiTokens & { model?: string | null })[] | null };
}): AiUsageEntry[] {
  const attempts = response.usage.iterations?.length ? response.usage.iterations : [response.usage];
  return attempts.map((attempt: ApiTokens & { model?: string | null }) => ({
    model: attempt.model || response.model,
    inputTokens: attempt.input_tokens ?? 0,
    outputTokens: attempt.output_tokens ?? 0,
    cacheReadTokens: attempt.cache_read_input_tokens ?? 0,
    cacheWriteTokens: attempt.cache_creation_input_tokens ?? 0,
  }));
}
