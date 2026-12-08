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

/** 作成者が決めるアクセスキー。ヘッダーで送るので、空白を除く半角の英数字・記号に限る */
export const isValidAccessKey = (key: unknown): key is string =>
  typeof key === "string" && /^[!-~]{4,64}$/.test(key);

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 保存するアクセスキー。キーそのものは持たない */
export interface StoredAccessKey {
  salt: string;
  hash: string;
  /** アクセスキーで入れた画面へ渡す通行証。キーを変えると作り直す */
  pass: string;
}

/** アクセスキーとして使える長さを超えるので、キーと取り違えない */
export const newAccessPass = () =>
  `pass.${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");

export const accessKeyHash = (salt: string, key: string) => sha256(`access:${salt}\n${key}`);
