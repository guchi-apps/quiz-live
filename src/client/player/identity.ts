/**
 * 参加URLの読み取りと、Cookie・localStorageへの保存。どちらかが残っていれば復帰できる。
 * テストできるように、DOMには触れず保存先を引数で受ける。
 */
import {
  decodeIdentity,
  encodeIdentity,
  expiredIdentityCookie,
  identityCookie,
  identityCookieName,
  type Identity,
} from "../../shared/identity.js";
import type { KeyValueStore } from "../common/connection.js";

export type { Identity };

export interface JoinUrl {
  eventId: string;
  teamCode: string | null;
}

/** `/e/<大会ID>` か `/e/<大会ID>/t/<チームコード>`。それ以外は`null`。 */
export function parseJoinPath(pathname: string): JoinUrl | null {
  const match = /^\/e\/([a-z0-9][a-z0-9-]{0,31})(?:\/t\/([a-z0-9-]{1,16}))?\/?$/.exec(pathname);
  return match ? { eventId: match[1]!, teamCode: match[2] ?? null } : null;
}

export interface CookieJar {
  /** `document.cookie` を読む */
  read(): string;
  write(cookie: string): void;
}

export interface IdentityStore {
  load(): Identity | null;
  save(identity: Identity): void;
  clear(): void;
}

export function identityStore(
  eventId: string,
  cookies: CookieJar,
  storage: KeyValueStore | null,
): IdentityStore {
  const key = `quiz-live:${eventId}:identity`;
  const prefix = `${identityCookieName(eventId)}=`;

  const fromCookie = () =>
    decodeIdentity(
      cookies
        .read()
        .split("; ")
        .find((item) => item.startsWith(prefix))
        ?.slice(prefix.length),
    );

  const fromStorage = () => {
    try {
      return decodeIdentity(storage?.getItem(key));
    } catch {
      return null;
    }
  };

  function save(identity: Identity) {
    const value = encodeIdentity(identity);
    const current = fromCookie();
    // 同じ内容は書き直さない。サーバーが発行した1年のCookieを画面で上書きすると、
    // Safariでは7日で消える扱いになる
    if (!current || encodeIdentity(current) !== value) {
      cookies.write(identityCookie(eventId, identity));
    }
    try {
      storage?.setItem(key, value);
    } catch {
      // プライベートブラウズなど。Cookieか復帰コードで戻れる
    }
  }

  return {
    load() {
      const identity = fromCookie() ?? fromStorage();
      // 片方だけ残っていたら、もう片方も戻す
      if (identity) save(identity);
      return identity;
    },
    save,
    clear() {
      cookies.write(expiredIdentityCookie(eventId));
      try {
        storage?.removeItem(key);
      } catch {
        // 読めない環境では、残ってもいない
      }
    },
  };
}
