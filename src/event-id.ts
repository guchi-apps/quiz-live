/** 大会ID。URLに載せるため、英小文字・数字・ハイフンの1〜32文字（先頭はハイフン以外）に限る。 */
export function isValidEventId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}
