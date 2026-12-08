/** 大会ID。URLに載せるため、英小文字・数字・ハイフンの1〜32文字（先頭はハイフン以外）に限る。 */
export function isValidEventId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}

/** 手で入力するので、見間違えやすい文字（0・o・1・l・i）を除く */
const ID_CHARACTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const ID_LENGTH = 6;

/** 新しく作る大会のID。使用済みかどうかは呼び出し側で確かめる。 */
export function newEventId(): string {
  // 文字ごとの出やすさが偏らないように、割り切れない端の値は捨てる
  const limit = 256 - (256 % ID_CHARACTERS.length);
  let id = "";
  while (id.length < ID_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(ID_LENGTH))) {
      if (byte < limit && id.length < ID_LENGTH) id += ID_CHARACTERS[byte % ID_CHARACTERS.length];
    }
  }
  return id;
}
