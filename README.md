# quiz-live

約200人が屋内で参加する「全員参加クイズ大会」のシステム。Cloudflare Workers の無料プランで動かす。

- 仕様: [docs/spec.md](docs/spec.md)
- 公開URL: `https://quiz-live.<アカウントのサブドメイン>.workers.dev`
- アプリの使い方の説明画面: 公開URLの `/about/`
- エージェント運用のルール: [CLAUDE.md](CLAUDE.md)

いまは進行の仕組み・回答の受付と、参加者の画面（登録・復帰・回答・正解発表・ランキング）、
スクリーン画面、司会用の画面とQRポスター、順位の集計と同点決勝まで。

## アイコンとホーム画面への追加

原本は `public/icons/icon.svg`（丸く切り抜く端末向けは `icon-maskable.svg`）。直したらPNGと
`favicon.ico` を作り直す（`librsvg2-bin` と ImageMagick を使う）。

```bash
cd public/icons
rsvg-convert -w 192 -h 192 icon.svg -o icon-192.png
rsvg-convert -w 512 -h 512 icon.svg -o icon-512.png
rsvg-convert -w 180 -h 180 -b '#10142b' icon.svg -o apple-touch-icon.png
rsvg-convert -w 512 -h 512 icon-maskable.svg -o icon-maskable-512.png
convert -background none icon-192.png -define icon:auto-resize=32,16 ../favicon.ico
```

- manifestは参加者用（`public/player.webmanifest`）と司会用（`public/admin.webmanifest`）の2つ。
  **参加者用に `start_url` を書かない**（開いていた大会のURLで起動させるため。固定すると大会IDが失われる）
- そのためChromeは参加者画面をインストール可能と判定しない（`start-url-not-valid`。headlessの
  Chromiumで確認）。Androidではショートカットになり、全画面で開かない場合がある。司会用は判定を満たす
- iPhoneはホーム画面から開くとSafariの登録が引き継がれないことがある（復帰コードで戻る）
- Service Workerは置かない（常時接続が前提で、古い画面がキャッシュに残るのを避ける）

## 手元で動かす

Node.js 22.12 以上（CIは24）。Cloudflareのアカウントやログインは要らない。

```bash
npm ci
npm run dev
```

- 管理者キーは、`.dev.vars.example` を `.dev.vars` にコピーして値を入れる（大会の作成と司会の操作に要る）
- 起動したら `http://localhost:8787/admin/` で「新しい大会を作る」を押す。大会IDが決まり、司会用画面が開く。
  作成していない大会IDは使えない
- `http://localhost:8787/?event=<大会ID>` で「接続しました」と出れば疎通している
- 問題は司会用画面のメニューの「問題」、大会名や進行の設定は「設定」で入力する
- 選択肢の画像も入力ページで付ける（自動で縮小する。設定ファイルには含まれない）
- 参加者の画面は、下のサンプル設定（チーム戦）を読み込んでから `http://localhost:8787/e/<大会ID>/t/red-7k2` を
  開くと登録できる。個人戦の設定では `http://localhost:8787/e/<大会ID>`
- スクリーン（プロジェクター）の画面は `http://localhost:8787/screen/?event=<大会ID>`。**F** で全画面。
  架空のデータで全状態を見るには `http://localhost:8787/screen/sample`
- 参加者画面の全状態は `http://localhost:8787/player/sample` で、設定を読み込まずに確認できる（架空データ）
- 画面用のTypeScript（`src/client/`）は、起動時と保存時に `public/build/` へ出力される
- ポートは環境変数 `PORT` で変える（`PORT=3001 npm run dev`）。デバッガのポートは `PORT + 500`
- Durable Objectsの中身は `.wrangler/state` に保存され、worktreeごとに分かれる

設定ファイルも司会用画面の「設定」から読み込める。コマンドで操作する場合は次のとおり
（1つ目の応答の `eventId` を `<大会ID>` に入れる）。

```bash
curl -X POST http://localhost:8787/api/events -H 'Authorization: Bearer <管理者キー>'
curl -X PUT http://localhost:8787/api/events/<大会ID>/config \
  -H 'Authorization: Bearer <管理者キー>' --data-binary @events/sample.json
curl -X POST http://localhost:8787/api/events/<大会ID>/commands \
  -H 'Authorization: Bearer <管理者キー>' --data '{"type":"open"}'
```

## 大会の運用

URLは公開URLに続けて書く。

1. 司会用画面 `/admin/` で「新しい大会を作る」を押す（キーは要らない）。表示された大会IDとアクセスキーを控えて
   「司会用画面へ進む」を押し、「画面で設定を入力する」から開く入力ページで大会名と問題を入力して「保存する」
   （設定ファイルを読み込んでもよい）。
   後から直すときは、問題は「問題」、大会名や進行の設定は「設定」（スマホはメニュー☰から）。別の端末や司会を手伝う人は、大会IDと
   アクセスキーを入力して開く（忘れたときは「アクセスキー」欄に管理者キーを入れて開き、「設定」で決め直す）。キーを入力せずに開けるのは、一度開いた端末で大会IDの付いた
   URL（`/admin/?event=<大会ID>`）を開いたときだけ
   問題が多いときは、入力ページの「問題」の「CSVを書き出す」でExcelへ出して編集し、「CSVを読み込む」で戻せる
   （戻した後に「保存する」を押す）。1行目は残し、〇×の問題は選択肢1・2に〇と×、正解に番号か〇×を入れる
2. 「設定」の「QRポスター」を開いて印刷し（A4縦・余白なし・背景の色を印刷）、会場に貼る
3. 本番は黄色の大きなボタンを順に押す（出題 → 締め切り → 回答人数を確認 → …）
4. 全問の発表後に「同点決勝が必要です」と出たら、その枠から同点決勝の問題を出し、締め切り → 正解発表
5. **大会後に結果を書き出してから削除する。** 「結果・管理」で順位と回答のCSVを保存し（同点決勝の予想値は回答のCSVに入る）、
   「大会のデータを削除」を押す。削除しなければ、データはCloudflare上に残り続ける

削除した後も、大会名・問題数・参加者数は開催の記録として大会の一覧に残る。また、Cloudflareのポイントインタイムリカバリの保持期間（30日）は内部に復元可能な状態が残る。

別の端末や司会を手伝う人が司会用画面を開くには、「設定」でコピーした司会用画面のURLも使える
（大会IDが入力済みになる。アクセスキーはURLに含まれないので別に伝える）。

## 検証

```bash
npm run typecheck   # wrangler types で型を生成してから tsc（サーバーと画面の2回）
npm test            # vitest（workerd上で実行。固定ポートを使わない）
npm run build:ci    # wrangler deploy --dry-run
```

## 負荷試験

200人分の端末を再現して、取りこぼし・二重送信・状態が届くまでの時間・使用量を確かめる
（`scripts/load-test.mjs`）。端末の再接続と回答の送り直しは、参加者画面と同じコードを使う。
実機で見る項目は [docs/test-checklist.md](docs/test-checklist.md)。

手元の開発サーバー（`npm run dev` を起動した状態で、別の端末から）:

```bash
npm run build:client
QUIZ_ADMIN_KEY=<.dev.vars の管理者キー> node scripts/load-test.mjs --url http://localhost:8787
```

PRのプレビュー（URLはPRのコメントにある）:

```bash
npm run build:client
QUIZ_ADMIN_KEY="$(op read op://apps/quiz-live/preview-admin-key)" \
  node scripts/load-test.mjs --url <プレビューのURL>
```

- 200台×20問で6〜7分。毎回新しい大会を作り、終わると（途中で失敗しても）大会のデータを削除する（残すときは `--keep`）
- 各問で20%の端末の回線を切る。10%は二重送信する（同じ回答を2回／違う選択肢を押し直し）
- `--players`・`--questions`・`--seconds`・`--grace`・`--drop`・`--duplicate` で変えられる
- 取りこぼしがあると終了コード1になる
- **本番のURLには向けない。** 本番のデータと無料枠を使ってしまう。無料枠はアカウント全体で数えるため、
  プレビューでの試験も本番の当日には行わない（1回で約2千リクエスト）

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

大会IDは作成のときに自動で決まる（6文字）。手で決めて使い始めることはできない。

## ブランチとリリース

本番公開は、issue-deckの公開画面でこのリポジトリを新方式へ切り替えたかどうかで経路が変わる。

| 方式 | 経路 | 操作 |
|---|---|---|
| 新方式 | `issue-<番号>` → `develop` → `release/<番号>` → `main` | 公開画面の「公開する」。点検・版上げ（`release-flow-version.yml`）・`main` へのマージ・稼働確認まで進む |
| 旧方式（切り替え前） | `issue-<番号>` → `develop` → `release-main/vX.Y.Z` → `main` | `release-develop-to-main.yml` がバージョンを上げて `main` 宛PRを作る。マージは人が行う |

## デプロイ

| タイミング | 起きること |
|---|---|
| `develop` 宛PR | CI（型チェック・テスト・ビルド）と、PRごとのプレビュー（`preview.yml`。URLはPRのコメントに出る） |
| `main` へのpush | `deploy.yml` がテスト後に本番へ配り、公開URLが今回のコミットを返すことを確かめる |

- 新方式で本番反映に失敗したときは、公開画面で「前の版へ戻す」を選べる（`deploy.yml` を戻す先のタグで
  起動する）。Durable Objectsの `migrations` が現在の `main` と違う版と、複数選択・順番選択の無い版（v0.18以前）へは
  戻せず、実行が失敗する
- GitHubのsecret: `CLOUDFLARE_API_TOKEN`／`CLOUDFLARE_ACCOUNT_ID`／`ADMIN_KEY`／`PREVIEW_ADMIN_KEY`。
  対応表は `.github/secrets-manifest.tsv`、値の正は1Password
- `ADMIN_KEY` はデプロイのたびにWorkerのSecretとして登録される
- `OPS_API_TOKEN` は使用量API（`GET /api/ai-usage`。AIで問題を作った回数とトークン数）のBearer。
  status-hubの「アプリ別のAI利用」が読む形で返す（status-hub側の連携先への追加は guchi-apps/status-hub#852）。
  値の正はstatus-hub側で、未登録ならこのAPIは401になる
- リポジトリはパブリックなので、接続先などの構成情報もvariableではなくsecretに置く
- プレビューは本番と別のDurable Objectsを持ち、PRを閉じると消える。フォークからのPRには作られない
- プレビューの管理者キーは本番と別の値で、1Passwordの `op://apps/quiz-live/preview-admin-key`。
  URLは誰でも開けるため、本番の `ADMIN_KEY` は渡していない
- プレビューで司会の操作をするときは、手元で動かすときの `curl` のURLをプレビューのURLに、
  `<管理者キー>` を `$(op read op://apps/quiz-live/preview-admin-key)` に置き換える
  （ヘッダーの引用符は二重引用符にする）
