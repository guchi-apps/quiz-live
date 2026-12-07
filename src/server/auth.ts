/** 管理キー（WorkerのSecret `ADMIN_KEY`）の照合。未設定なら誰も通さない。 */
export async function isAdminKey(env: object, key: unknown): Promise<boolean> {
  const expected = (env as { ADMIN_KEY?: string }).ADMIN_KEY;
  if (!expected || typeof key !== "string") return false;

  // 長さの違いが処理時間に出ないよう、ハッシュ同士を比べる
  const digest = (value: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([digest(key), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}
