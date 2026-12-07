# quiz-live

約200人が屋内で参加する「全員参加クイズ大会」のシステム。Cloudflare Workers の無料プランで動かす。

- 仕様: [docs/spec.md](docs/spec.md)
- 公開URL: `https://quiz-live.<アカウントのサブドメイン>.workers.dev`
- エージェント運用のルール: [CLAUDE.md](CLAUDE.md)

いまは土台だけで、画面は大会のDurable ObjectへつながるWebSocketの接続確認のみ。

## 手元で動かす

Node.js 22.12 以上（CIは24）。Cloudflareのアカウントやログインは要らない。

```bash
npm ci
npm run dev
```

- 起動したら `http://localhost:8787/?event=demo` を開く。「接続しました」と出れば疎通している
- ポートは環境変数 `PORT` で変える（`PORT=3001 npm run dev`）。デバッガのポートは `PORT + 500`
- Durable Objectsの中身は `.wrangler/state` に保存され、worktreeごとに分かれる
- 管理キーを使う機能を試すときは `.dev.vars.example` を `.dev.vars` にコピーして値を入れる

## 検証

```bash
npm run typecheck   # wrangler types で型を生成してから tsc
npm test            # vitest（workerd上で実行。固定ポートを使わない）
npm run build:ci    # wrangler deploy --dry-run
```

## 構成

| パス | 内容 |
|---|---|
| `src/index.ts` | Worker。`/api/*` を処理する |
| `src/quiz-event.ts` | 大会1つを担当するDurable Object（SQLite・Hibernation API） |
| `public/` | 静的ファイル。Workerを起動せずに配信される |
| `test/` | テスト |
| `wrangler.jsonc` | Workerの設定 |

| API | 内容 |
|---|---|
| `GET /api/events/<大会ID>/ws` | 大会のWebSocket。接続直後に `hello` を受け取る。`ping` を送ると `pong` が返る |
| `GET /api/app-version` | 稼働中の版とコミット |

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
