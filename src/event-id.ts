/** 大会ID。URLに載せるため、英小文字・数字・ハイフンの1〜32文字（先頭はハイフン以外）に限る。 */
export function isValidEventId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}

/** 手で入力するので、見間違えやすい文字（0・o・1・l・i）を除く */
const ID_CHARACTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const ID_LENGTH = 6;

/** 見間違えやすい文字を除いた、`length`文字のランダムな文字列 */
export function randomCode(length: number): string {
  // 文字ごとの出やすさが偏らないように、割り切れない端の値は捨てる
  const limit = 256 - (256 % ID_CHARACTERS.length);
  let code = "";
  while (code.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < limit && code.length < length) code += ID_CHARACTERS[byte % ID_CHARACTERS.length];
    }
  }
  return code;
}

/** 新しく作る大会のID。使用済みかどうかは呼び出し側で確かめる。 */
export const newEventId = () => randomCode(ID_LENGTH);
