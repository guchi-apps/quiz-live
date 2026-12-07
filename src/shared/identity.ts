/**
 * 端末に残す「自分が誰か」の形。サーバー（Cookieの発行）と画面（読み書き）で共有する。
 *
 * 復帰コードも一緒に残す。サーバーはハッシュしか持たないため、画面でいつでも見られるように
 * するには端末側に要る。
 */

/** 復帰コードの桁数。IPを分散した総当たりに備えて6桁にしている */
export const RECOVERY_CODE_LENGTH = 6;

export interface Identity {
  participantId: string;
  recoveryCode: string;
}

/** 大会ごとに分ける */
export const identityCookieName = (eventId: string) => `ql_${eventId}`;

export const encodeIdentity = ({ participantId, recoveryCode }: Identity) =>
  `${participantId}.${recoveryCode}`;

export function decodeIdentity(value: string | null | undefined): Identity | null {
  const match = /^([A-Za-z0-9-]{1,64})\.(\d+)$/.exec(value ?? "");
  if (!match || match[2]!.length !== RECOVERY_CODE_LENGTH) return null;
  return { participantId: match[1]!, recoveryCode: match[2]! };
}

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/** `HttpOnly`は付けない（画面が読んで使う）。参加画面（`/e/<大会ID>`）にだけ送られる。 */
const cookie = (eventId: string, value: string, maxAge: number) =>
  `${identityCookieName(eventId)}=${value}; Path=/e/${eventId}; Max-Age=${maxAge}; Secure; SameSite=Lax`;

export const identityCookie = (eventId: string, identity: Identity) =>
  cookie(eventId, encodeIdentity(identity), ONE_YEAR_SECONDS);

export const expiredIdentityCookie = (eventId: string) => cookie(eventId, "", 0);
