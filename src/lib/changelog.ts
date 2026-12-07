export type ChangelogEntry = {
  version: string;
  /** ISO 8601 (YYYY-MM-DD) */
  date: string;
  /** 何が変わったか。1項目1行 */
  changes: string[];
  /** どう使うか（どこを開く / 何を押す / どうなれば成功か）。無い版もある */
  usage?: string[];
};

/**
 * 利用者向けの更新履歴。新しい順に並べる。
 *
 * develop→mainのリリースフローが生成した文面を、`npm version`の`version` lifecycle
 * （`scripts/version-changelog.mjs`）が先頭へ挿入する。手で直すときは、利用者が画面で
 * 体感できる変更だけを書き、過去の版は変えない。
 */
export const APP_CHANGELOG: ChangelogEntry[] = [];
