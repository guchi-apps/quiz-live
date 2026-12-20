# quiz-live 固有ルール

このリポジトリで作業するClaude Codeエージェント向けのルール。

ローカル実行ではユーザー個人環境のグローバルルール（`~/.claude/CLAUDE.md`）も読み込まれるが、
**GitHub Actions上での無人実行はリポジトリをチェックアウトしたワークツリーしか参照できない**
ため、それらは読み込まれない。無人実行でも守られる必要があるルールは、このファイルに書く。

## アプリ概要

約200人が屋内で参加する全員参加クイズ大会のシステム。**仕様の正は [docs/spec.md](docs/spec.md)。**

| 項目 | 値 |
|---|---|
| 公開URL | `quiz-live.<アカウントのサブドメイン>.workers.dev` |
| 種別 | Cloudflare Workers + Durable Objects（SQLite）+ 静的ファイル（TypeScript・npm） |
| 本番ポート | なし（VPSを使わない） |
| データベース | Durable ObjectsのSQLite。1大会1オブジェクト |

リポジトリはパブリック。接続先などの構成情報はGitHubのvariableではなくsecretに置く。

## 出力言語

エージェントの出力は日本語で書く。対象は成果物（コミットメッセージ・PR・Issueコメント）
だけでなく、**応答本文・作業の要約・TODO・提示する計画・ツール実行時の説明といった画面に
出る文章も含む**。コード・識別子・ファイルパス・コマンド・設定値・ログやエラーメッセージの
引用は原文（英語）のままでよい。

## 検証コマンド

```bash
npm run typecheck
npm test
npm run build:ci
```

`npm run dev` は `PORT`（未設定なら8787）で起動する。**型チェック・テストが通ることと、
実際の動作が正しいことは別。** 振る舞いが変わる変更では両方を確かめる。

テストは固定ポート・共有ファイルを使わない（複数のworktreeで同時に走る）。

## 実装の決まり

- **無料枠を守る**（1日10万リクエスト）。状態の定期確認は切断中の10秒ごとに限る
- WebSocketは `ctx.acceptWebSocket`（Hibernation API）で受ける。`ws.accept()` は使わない。
  休止でメモリは消えるため、状態はSQLiteかソケットの添付に置く
- Workerを先に通すのは `/api/*` だけ（`assets.run_worker_first`）。静的ファイルは無料枠を消費しない
- Durable Objectsの `migrations` は追記のみ。適用済みのタグは書き換えない
- bindingを足したら `wrangler.jsonc` の **`previews` にも同じものを書く**（本番の設定は引き継がれない）
- プレビューで要るWorkerのSecretは `preview.yml` が `wrangler preview --secrets-file` で渡す。
  プレビューのURLは公開されるため、本番と別の値にする
- PRのプレビューは `wrangler preview` を使う。**バージョンのpreview URL（`wrangler versions upload`）は
  Durable ObjectsのあるWorkerでは発行されない**
- `compatibility_date` は、テストが使うworkerdが対応する日付より後にしない
- メッセージの型は `src/shared/protocol.ts` にだけ置く。選択肢の番号は1始まり
- 画面（`src/client/`）は `tsc` で `public/build/` へそのまま出力する。**`src/client/`・`src/shared/` の
  相対importには拡張子 `.js` を付ける**（付けないとブラウザで読み込めない）。出力は
  `wrangler.jsonc` の `build.command` が行う（`dev`・`deploy`・`preview`・`types` で走る）
- 画面のCSSで `:has(#id)` を使うと、その規則全体がID1つ分の詳細度になる。`:has(#id) > *` は
  子の `#id { … }` に勝つので、当てたくない子は `:not(#id)` で外す
- `tsconfig.json` はDOM無しで `src/**` を型検査する。`src/client/` にDOMの型を使うファイルを足したら
  `tsconfig.json` の `exclude` にも書き、テストから使う判定はDOMを使わないファイルへ分ける

## 依存関係の追加

新しい依存関係（パッケージ・ライブラリ・ツール）を追加する前には、必ずユーザーに確認を取る。

GitHub Actions上の無人実行では、その場で確認を取る相手がいない。追加が必要だと判断した場合は
追加せずに作業を止め、`00.check-user`ラベル（と理由を表す`01.check-blocked`）を付与した
うえで、なぜ必要かをIssueコメントで相談する。

依存を足して `npm` がinstallスクリプトの未承認を警告したら、`npm approve-scripts <pkg>` を実行して
`package.json` の差分もコミットする。

## シークレットの扱い

- APIキー・トークン・パスワード等の実シークレットをコミットしない。コミットしてよいのは、
  値を空にしたサンプル（`.dev.vars.example`）と、1Passwordの`op://vault/item/field`形式の
  参照だけを書いた対応表（`.github/secrets-manifest.tsv`）に限る
- **1Passwordは「人が管理する唯一の正」だが、GitHub Actionsの実行時の取得先ではない**
  （日次レート制限がある）。ワークフローはGitHubのsecretから取得し、同期は
  `scripts/sync-github-secrets.sh`（値を変更したときだけ実行する）
- `.github/secrets-manifest.tsv`で`scope`が`repo`の行に`SOURCE`が`-`のものを作らない

## 全アプリ共通の共有知識（shared context）

複数アプリで再利用できる知識は共有知識リポジトリ（`guchi-apps/docs`）で管理する。
GitHub Actions実行では`.shared-context/`へcheckoutされ、ローカル実行では`~/apps/_docs`を
参照できる。**`.shared-context/`配下は読み取り専用として扱い、編集・`git add`・
コミットを行わない。**

読む順序は、`CLAUDE.md`（索引）→ 自分の役割の`agent-rules/` → 必要に応じて
`knowledge/` → 設計判断が要るときだけ`standards/` → 手作業の設定手順が要るときだけ
`guides/`。内容が矛盾する場合はこのファイルを優先する。

実装中に得た知見は、このリポジトリの`docs/`か`CLAUDE.md`へ書くのと、同じ内容を
「知見メモ」コメント（`<!-- knowledge-candidate -->`）としてIssueへ投稿するのを**両方**行う。
共有知識へ格上げすべきかどうかは判定しない。

# Issueごとの複数Claude Codeエージェント運用

## ブランチ運用

- `main`は本番環境と一致するリリース用ブランチで、直接コミット・pushしない。`develop`が
  日常の開発ブランチで、本番へ反映する変更は`develop`→`main`のPull RequestをCI通過後に
  マージする
- Issue単位の作業ブランチは`develop`から作成し、**ブランチ名は`issue-<Issue番号>`とする**
  （例: `issue-123`）。進捗の遷移とcloseはこの命名だけを見ているため、違う命名では
  進捗が一切動かない

## Issueの進捗

**進捗はGitHub ProjectsのStatusで管理する。唯一の正はStatusで、進捗ラベルは存在しない。**
Statusを進めるのはissue-deckだけで、各ワークフローは進捗報告API（`POST /api/progress`）へ
報告する。`gh issue edit`で進捗を付け替えることはできない。

`Ready` → `Planning`（`21.plan-required`のときだけ）→ `Implementation` →
`Develop PR` → `Develop` → `Release` → `Done`（mainへマージ完了。この時点でclose）。

`00.check-user`（ユーザーのチェックが必要）はどの段階でも併用でき、**付けるときは理由を
表す`01.check-*`ラベルも1枚あわせて付ける**（そのリポジトリに定義が無ければ付けなくてよい）。
`11.local`が付いている間は無人実行がそのIssueに対して何も行わない。

## 実装エージェントの禁止事項

- `main` / `develop` への直接コミット・push
- 他Issueのブランチ・worktreeの編集
- **担当Issue以外の実装。** 作業中に別件を新規Issueとして起票するのはよいが、そのIssueを
  このセッション・このブランチで実装しない
- 不要なforce push
- 自分が作成したPull Requestの自己マージ

## 自動マージ不可カテゴリ（`00.check-user`付与対象）

認証・認可／DBスキーマ変更・マイグレーション／本番環境の設定／GitHub Actionsやデプロイ設定／
Secretsや環境変数／課金・決済／大規模な依存関係の更新／`develop`→`main`のマージ。

**`develop`宛のPRは、これらに当たるだけでは止めない**（`merge-policy`は既定の`relaxed`）。人の確認は
`develop`→`main`のマージで行う。`develop`宛で止まるのは、自動レビューが直すべき問題を見つけた場合、
Issueに`22.merge-confirm-required`・`23.preview-required`がある場合、`.shared-context/`が混入した場合など。
`.github/workflows/**`を変えるPRは、自動レビューを実行できず確認待ちになることがある。

## PR本文テンプレート

`develop`宛のPRには次を記載する。対応Issueは`closes #番号`を使わず`#番号`のみ
（developマージ時点ではissueをcloseしない運用のため）。

- 対応Issue
- 実装内容
- テスト内容
- 確認方法
- 注意点

## ワークフローの構成

このリポジトリが持つワークフロー:

- `ci.yml` … 型チェック・テスト・ビルド
- `deploy.yml` … `main`へのpushで本番へ配り、タグとGitHub Releaseを作る
- `preview.yml` … `develop`宛PRごとのプレビュー
- `issue-labels.yml` … 進捗の状態遷移をイベント駆動で報告する
- `release-develop-to-main.yml` … バージョンbump PRと develop→main のPR作成（旧方式の公開）
- `release-flow-version.yml` … 新方式の公開（issue-deckの公開画面の「公開する」）の版上げ。
  ファイル名・`run-name`・入力名はissue-deckとの対応なので変えない。版の上げ方は上の旧方式と揃える
- `version-tag-check.yml` … バージョンの上げ忘れをmain宛PRで落とす。**消さないこと**
- `sync-secrets.yml` … 1Passwordから`.github/secrets-manifest.tsv`のとおりに同期する

`uses:`で`guchi-apps/issue-deck`を参照しているものは**トリガー定義だけを持つ薄いcaller**で、
ジョブ本体はissue-deck側にある。参照は`@workflows/vN`のタグ固定で、タグを上げるPull Requestは
issue-deckの画面（設定＞フリート運用）から配られる。**callerに書ける`with:`は、参照している
タグ時点の再利用ワークフローが持つ入力だけ。**

自動レビュー・自動修復のcallerも置いている:

- `claude-review-develop.yml` … `develop`宛PRの自動レビューと、低リスクPRの自動マージ
  （`merge-policy`は指定せず`relaxed`。変更カテゴリだけでは止めない）
- `claude-review-fix.yml` … 自動レビューの指摘の自動修正
- `claude-ci-fix.yml`・`claude-conflict-resolve.yml` … CI失敗・コンフリクトの自動修復
- `claude-pr-repair.yml` … 対応Issueの無いPR（バンプPR・リリースPR）の修復（手動起動）
- `deploy-retry.yml` … 本番デプロイの失敗を1回だけ再実行

## 前の版へ戻すデプロイ

`deploy.yml`は`rollback_ref`（戻す先のタグ）を指定した手動起動で前の版を配る。issue-deckの戻し判定は
`prisma/migrations/`しか見ないため、**戻せない版は`deploy.yml`側で止める**。

- Durable Objectsの`migrations`（`wrangler.jsonc`）が`main`と違う版へは戻さない
- **SQLiteのスキーマ変更（`src/`内のSQL）は自動では検出できない。** 前の版のコードでも読み書きできる
  形（列・テーブルの追加）で変える。それができない変更を入れる公開では、戻す選択肢を使わない

## リポジトリ設定（ファイルでは管理できないもの）

- 「Allow auto-merge」と「マージ後にブランチを自動削除」を有効にしている
- `develop`・`main`は`lint-and-build`を必須チェックにしている（管理者は強制対象外）。
  **`ci.yml`のジョブ名を変えるときはブランチ保護も直す**（直さないとPRがマージできなくなる）
