/** Excelで開くCSVの書き出し。UTF-8のBOMとCRLFを付ける。 */

export type Cell = string | number | null;

/** Excelが数式として実行する値の先頭 */
const FORMULA = /^[=+\-@\t\r＝＋－＠]/;
const NEGATIVE = /^-\d+(\.\d+)?$/;

/**
 * 自由入力の値は、`=`などで始まるとExcelが数式として実行する。
 * 先頭に`'`を付けて文字列にする（負の数はそのまま）。
 */
function escapeCell(value: Cell): string {
  let text = value === null ? "" : String(value);
  if (FORMULA.test(text) && !NEGATIVE.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 書き出しで付けた`'`を外す */
export const unescapeCell = (text: string): string =>
  text.startsWith("'") && FORMULA.test(text.slice(1)) ? text.slice(1) : text;

export const toCsv = (rows: Cell[][]): string =>
  `﻿${rows.map((row) => row.map(escapeCell).join(",")).join("\r\n")}\r\n`;

/** CSVを行と値に分ける。引用符の中の改行は`\n`にそろえる */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  const source = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at]!;
    if (quoted) {
      if (char !== '"') value += char;
      else if (source[at + 1] === '"') {
        value += '"';
        at += 1;
      } else quoted = false;
    } else if (char === '"' && value === "") quoted = true;
    else if (char === ",") {
      row.push(value);
      value = "";
    } else if (char === "\n") {
      rows.push([...row, value]);
      row = [];
      value = "";
    } else value += char;
  }
  if (value !== "" || row.length > 0) rows.push([...row, value]);
  return rows;
}
