import { randomCode } from "../event-id";

/** 管理者キー（WorkerのSecret `ADMIN_KEY`）の照合。未設定なら誰も通さない。 */
export const isAdminKey = (env: object, key: unknown) =>
  matchesSecret((env as { ADMIN_KEY?: string }).ADMIN_KEY, key);

/** 使用量APIのトークン（WorkerのSecret `OPS_API_TOKEN`）の照合。未設定なら誰も通さない */
export const isOpsToken = (env: object, key: unknown) =>
  matchesSecret((env as { OPS_API_TOKEN?: string }).OPS_API_TOKEN, key);

async function matchesSecret(expected: string | undefined, key: unknown): Promise<boolean> {
  if (!expected || typeof key !== "string") return false;

  // 長さの違いが処理時間に出ないよう、ハッシュ同士を比べる
  const digest = (value: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([digest(key), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/** 作成時にサーバーが決めるアクセスキーの文字数。手で入力するので大会IDと同じ文字だけを使う */
export const ACCESS_KEY_LENGTH = 8;

export const newAccessKey = () => randomCode(ACCESS_KEY_LENGTH);

/** 管理者キーで決め直すアクセスキー。ヘッダーで送るので、空白を除く半角の英数字・記号に限る */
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

/**
 * 回数の制限で同じ相手として数える単位。IPv6は1回線に/64以上が割り当てられ、
 * その中でアドレスを変えられるので、上位64ビットにまとめる
 */
export function ipBlock(ip: string): string {
  const address = ip.trim().toLowerCase();
  // IPv4（IPv6に埋め込んだ形も）はそのまま
  if (!address.includes(":") || address.includes(".")) return address;
  const [head = "", tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
