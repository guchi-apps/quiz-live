# quiz-live

約200人が屋内で参加する「全員参加クイズ大会」のシステム。Cloudflare Workers の無料プランで動かす。

- 仕様: [docs/spec.md](docs/spec.md)
- 公開URL: `https://quiz-live.<アカウントのサブドメイン>.workers.dev`
- エージェント運用のルール: [CLAUDE.md](CLAUDE.md)

いまは進行の仕組みと回答の受付までで、画面は接続と進行状態を表示する確認用の1枚のみ。

## 手元で動かす

Node.js 22.12 以上（CIは24）。Cloudflareのアカウントやログインは要らない。

```bash
npm ci
npm run dev
```

- 起動したら `http://localhost:8787/?event=demo` を開く。「接続しました」と出れば疎通している
- 画面用のTypeScript（`src/client/`）は、起動時と保存時に `public/build/` へ出力される
- ポートは環境変数 `PORT` で変える（`PORT=3001 npm run dev`）。デバッガのポートは `PORT + 500`
- Durable Objectsの中身は `.wrangler/state` に保存され、worktreeごとに分かれる
- 管理キーを使う機能を試すときは `.dev.vars.example` を `.dev.vars` にコピーして値を入れる

司会用画面ができるまでは、次のように操作する（`<管理キー>` は `.dev.vars` の値）。

```bash
curl -X PUT http://localhost:8787/api/events/demo/config \
  -H 'Authorization: Bearer <管理キー>' --data-binary @events/sample.json
curl -X POST http://localhost:8787/api/events/demo/commands \
  -H 'Authorization: Bearer <管理キー>' --data '{"type":"open"}'
```

## 検証

```bash
npm run typecheck   # wrangler types で型を生成してから tsc（サーバーと画面の2回）
npm test            # vitest（workerd上で実行。固定ポートを使わない）
npm run build:ci    # wrangler deploy --dry-run
```

## 構成

| パス | 内容 |
|---|---|
| `src/index.ts` | Worker。`/api/*` を処理する |
| `src/server/` | 大会1つを担当するDurable Object（SQLite・Hibernation API）と集計 |
| `src/shared/` | サーバーと画面で共有する型・大会の設定の形式チェック |
| `src/client/` | 画面用のTypeScript |
| `events/sample.json` | サンプルの大会の設定。本番の設定はコミットしない |
| `public/` | 静的ファイル。Workerを起動せずに配信される |
| `test/` | テスト |
| `wrangler.jsonc` | Workerの設定 |

APIと、大会の設定の形式は [docs/spec.md](docs/spec.md) にある。

大会IDは英小文字・数字・ハイフンの1〜32文字。

## ブランチとリリース

- `issue-<番号>` → `develop` → `release-main/vX.Y.Z` → `main`
- バージョンの引き上げと `main` 宛PRの作成は `release-develop-to-main.yml`。`main` へのマージは人が行う

## デプロイ

| タイミング | 起きること |
|---|---|
| `develop` 宛PR | CI（型チェック・テスト・ビルド）と、PRごとのプレビュー（`preview.yml`。URLはPRのコメントに出る） |
| `main` へのpush | `deploy.yml` がテスト後に本番へ配り、公開URLが今回のコミットを返すことを確かめる |

- GitHubのsecret: `CLOUDFLARE_API_TOKEN`／`CLOUDFLARE_ACCOUNT_ID`／`ADMIN_KEY`。対応表は
  `.github/secrets-manifest.tsv`、値の正は1Password
- `ADMIN_KEY` はデプロイのたびにWorkerのSecretとして登録される
- リポジトリはパブリックなので、接続先などの構成情報もvariableではなくsecretに置く
- プレビューは本番と別のDurable Objectsを持ち、PRを閉じると消える。URLは誰でも開けるため、
  本番の `ADMIN_KEY` は渡していない。フォークからのPRには作られない
