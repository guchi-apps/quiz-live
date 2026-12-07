/** 参加登録と復帰。保存する個人情報はニックネームだけにする。 */
import type { EventConfig } from "../shared/config";
import { RECOVERY_CODE_LENGTH } from "../shared/identity";
import type { JoinResult } from "../shared/protocol";

const NICKNAME_MAX = 16;
const RECOVERY_CODES = 10 ** RECOVERY_CODE_LENGTH;

/** 復帰の失敗を数える時間 */
const FAILURE_WINDOW_MS = 60_000;
/** 1つのIPが、同じニックネームで失敗できる回数 */
const MAX_FAILURES_PER_NICKNAME = 5;
/** 1つのIPが失敗できる回数。携帯回線は多人数が同じIPになるため、上より大きくする */
const MAX_FAILURES_PER_IP = 30;

/** 前後の空白を除いた1〜16文字。制御文字は不可。使えなければ`null`。 */
export function normalizeNickname(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // 端末によって文字の組み立て方が違っても、復帰で一致するようにそろえる
  const nickname = value.normalize("NFC").trim();
  const length = [...nickname].length;
  if (length < 1 || length > NICKNAME_MAX) return null;
  return /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(nickname) ? null : nickname;
}

/** 復帰コード。全角の数字で入力されても受け付ける。 */
export function normalizeRecoveryCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.normalize("NFKC").trim();
  return code.length === RECOVERY_CODE_LENGTH && /^\d+$/.test(code) ? code : null;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const recoveryHash = (nickname: string, code: string) => sha256(`recovery:${nickname}\n${code}`);

function newRecoveryCode(): string {
  const [random] = crypto.getRandomValues(new Uint32Array(1));
  return String(random! % RECOVERY_CODES).padStart(RECOVERY_CODE_LENGTH, "0");
}

export interface JoinResponse {
  status: number;
  body: JoinResult;
}

const refuse = (status: number, error: string): JoinResponse => ({
  status,
  body: { ok: false, error },
});

const joined = (participantId: string, nickname: string, recoveryCode: string): JoinResponse => ({
  status: 200,
  body: { ok: true, participantId, nickname, recoveryCode },
});

export interface RegisterInput {
  /** 端末が作る一意のID。応答が届かず送り直しても、参加者が増えないようにする */
  requestId: string;
  nickname: string;
  teamCode: string | null;
}

export async function register(
  sql: SqlStorage,
  input: RegisterInput,
  config: () => EventConfig | null,
  add: (participant: { nickname: string; teamCode: string | null; recoveryHash: string }) => string,
): Promise<JoinResponse> {
  // 同じニックネームで使われていないコードを選ぶ（重なると、復帰先を決められない）
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = newRecoveryCode();
    const hash = await recoveryHash(input.nickname, code);
    // ここから下はawaitを挟まない（同時の登録が割り込まないように）

    const used = sql
      .exec(
        "SELECT 1 FROM participants WHERE nickname = ? AND recovery_hash = ?",
        input.nickname,
        hash,
      )
      .toArray();
    if (used.length > 0) continue;

    // 送り直し。ニックネームとチームは最初のまま、読めなかった復帰コードだけを出し直す
    const previous = sql
      .exec<{ id: string; nickname: string }>(
        `SELECT p.id, p.nickname FROM registrations r
         JOIN participants p ON p.id = r.participant_id WHERE r.request_id = ?`,
        input.requestId,
      )
      .toArray()[0];
    if (previous) {
      // 復帰コードのハッシュはニックネーム込み。違う名前での使い回しは受け付けない
      if (previous.nickname !== input.nickname) return refuse(409, "もう一度登録してください");
      sql.exec("UPDATE participants SET recovery_hash = ? WHERE id = ?", hash, previous.id);
      return joined(previous.id, previous.nickname, code);
    }

    const current = config();
    // 個人戦かチーム戦かが決まる前に登録すると、チームなしの参加者ができてしまう
    if (!current) return refuse(409, "準備中です。しばらくお待ちください");

    let teamCode: string | null = null;
    if (current.mode === "team") {
      if (!current.teams.some((team) => team.code === input.teamCode)) {
        return refuse(409, "チームのQRコードを読み取ってください");
      }
      teamCode = input.teamCode;
    }

    const id = add({ nickname: input.nickname, teamCode, recoveryHash: hash });
    sql.exec(
      "INSERT INTO registrations (request_id, participant_id) VALUES (?, ?)",
      input.requestId,
      id,
    );
    return joined(id, input.nickname, code);
  }
  return refuse(409, "復帰コードを発行できません。別のニックネームにしてください");
}

export async function recover(
  sql: SqlStorage,
  input: { nickname: string; code: string; ip: string },
): Promise<JoinResponse> {
  // IPアドレスはそのまま保存しない
  const [ipHash, hash] = await Promise.all([
    sha256(`ip:${input.ip}`),
    recoveryHash(input.nickname, input.code),
  ]);
  // ここから下はawaitを挟まない（同時の試行が上限をすり抜けないように）

  const now = Date.now();
  sql.exec("DELETE FROM recovery_failures WHERE failed_at <= ?", now - FAILURE_WINDOW_MS);
  const failures = sql
    .exec<{ total: number; same: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(nickname = ?), 0) AS same
       FROM recovery_failures WHERE ip_hash = ?`,
      input.nickname,
      ipHash,
    )
    .one();
  if (failures.same >= MAX_FAILURES_PER_NICKNAME || failures.total >= MAX_FAILURES_PER_IP) {
    return refuse(429, "何度も間違えています。1分待ってから、もう一度お試しください");
  }

  const participant = sql
    .exec<{ id: string }>(
      "SELECT id FROM participants WHERE nickname = ? AND recovery_hash = ?",
      input.nickname,
      hash,
    )
    .toArray()[0];
  if (!participant) {
    sql.exec(
      "INSERT INTO recovery_failures (ip_hash, nickname, failed_at) VALUES (?, ?, ?)",
      ipHash,
      input.nickname,
      now,
    );
    return refuse(404, "ニックネームか復帰コードが違います");
  }
  return joined(participant.id, input.nickname, input.code);
}
