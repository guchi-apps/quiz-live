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
export const APP_CHANGELOG: ChangelogEntry[] = [
  {
    version: "0.2.0",
    date: "2026-12-08",
    changes: [
      "参加者が参加登録できるようになりました。ニックネームを入れて参加でき、回線が切れたりページを開き直したりしても、復帰コード（6桁）で同じ参加者として戻れます。クイズの進行と回答の受付にも対応し、参加者は選択肢を選んで回答できます。",
    ],
    usage: [
      "1. 参加者用の画面を開き、ニックネームを入力して参加する",
      "2. 表示される6桁の復帰コードを控えておく",
      "3. 出題されたら選択肢を選んで回答する",
      "4. 接続が切れたりページを開き直したりしたら、復帰コードを入力して元の参加者として戻る",
    ],
  },];
