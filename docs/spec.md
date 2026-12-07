# quiz-live 仕様

約200人が屋内で参加する「全員参加クイズ大会」（オールスター感謝祭のような選択式）のシステム。
Cloudflare Workers の無料プランで動かす。以降のIssueはこの文書を拠り所にする。

## 前提

- 参加者は全員、自分のスマホの回線（4G/5G）を使う。会場にWi-Fiはなく、**屋内で電波は弱い前提**
- 参加用のURLは事前に配布し、当日も会場にQRコードを掲示する
- 画面は3つ：**参加者（スマホ）**／**スクリーン（プロジェクター）**／**司会用**
- スクリーンが主役で、スマホは回答ボタン。スマホ側でやりとりするデータは最小限にする
- **回答速度は採点に使わない**（回線速度の差で不公平になるため）。正解数（問題ごとの点数）で順位を決める
- 同点の扱いは、初期設定では数値予想問題を出し、正解に近い順に順位を決める
- 個人戦とチーム戦を設定で切り替えられる。チーム戦では**チームごとに別のQRコード（URL）**を使う
- ニックネームは自由入力。Cookieとブラウザ内の保存、4桁の復帰コードで同じ人として復帰できる
- 1つのサーバーで複数の大会を扱えるようにする（大会ID付きのURL）

## 構成

| 部分 | 使うもの |
|---|---|
| 3画面の配信 | Workers の静的ファイル配信 |
| 進行の状態と回答の保存 | Durable Objects（SQLite）。1つの大会を1つのオブジェクトが担当する |
| リアルタイムの配信 | WebSocket。待機中は課金されない方式（Hibernation API）を使う |
| URL | `quiz-live.<アカウントのサブドメイン>.workers.dev` |
| 管理キー | Workers の Secret `ADMIN_KEY` |

## 無料枠を守るための方針

- 無料枠は1日10万リクエスト。2秒ごとに状態を確認する方式は使わない（200人×1時間で約36万件になるため）
- WebSocketが基本。切断中だけ10秒ごとに状態を確認する
- 見込みの使用量は、200人×1時間×20問で約1万件

## 大会の設定

JSONで書き、管理キーが必要な `PUT /api/events/<大会ID>/config` で読み込む（Durable Objectに保存する）。
リポジトリに置くのはサンプルの [events/sample.json](../events/sample.json) だけで、本番の設定
（問題と正解を含む）はコミットしない。形式の定義と検査は `src/shared/config.ts`。

| 項目 | 内容 | 省略時 |
|---|---|---|
| `title` | 大会名（必須） | |
| `mode` | `individual`／`team` | `individual` |
| `teams` | `[{ code, name, color }]`。チーム戦で2件以上。`code` は参加URLに使う（英小文字・数字・ハイフン）、`color` は `#rrggbb` | |
| `teamScoring` | `average`（平均）／`sum`（合計） | `average` |
| `defaultSeconds` | 制限時間 | 15 |
| `graceSeconds` | 猶予時間 | 10 |
| `allowChange` | 締め切りまで回答を変更できるか | `false` |
| `rankingSize` | ランキングで表示する人数 | 10 |
| `tiebreak` | `{ "type": "numeric", "upToRank": 3 }`／`{ "type": "none" }` | numeric・3 |
| `questions` | `[{ q, choices, answer, points?, seconds?, note? }]`。1〜200問、`choices` は2〜4個 | 点数1 |
| `tiebreakQuestions` | 数値予想問題 `[{ q, answer, unit? }]` | なし |

- **選択肢の番号は1始まり**（`answer: 1` は最初の選択肢）。通信・保存も同じ
- 知らない項目があるとエラーにする（書き間違いが初期値で通らないように）
- 読み込めるのは待機中で、回答が残っていないときだけ

## 進行の状態

`idle`（待機）→ `question`（出題中）→ `closed`（締め切り）→ `reveal`（正解発表）→ `ranking`（ランキング）

| 操作（`type`） | 使えるとき | 起きること |
|---|---|---|
| `open`（`number`を省くと次の問題） | 出題中以外 | 出題する。出し直しは、その問題の回答を消す |
| `close` | 出題中 | 締め切る |
| `reveal` | 締め切り後 | 正解を発表し、集計の対象にする |
| `ranking` | 出題中以外 | ランキングを表示する |
| `idle` | いつでも | 待機に戻す |
| `resetAnswers` | いつでも | 全問の回答を消して待機に戻す。参加者は残る |
| `resetAll` | いつでも | 回答と参加者を消して待機に戻す。設定は残る |

- 出題中は、制限時間が過ぎても猶予時間が終わるまで受け付け、終わったら自動で締め切る
- 正解は `reveal` になるまで参加者・スクリーンへ送らない

## 回答の受付

- 回答には端末で作った `answerId` と、出題の通し番号 `round` を付け、返事が届くまで送り直す
- 返事は `accepted`／`already`／`closed`／`unknown`。記録した `answerId` の送り直しは、締め切り後でも `accepted`
- `allowChange` が `false` なら最初の回答、`true` なら締め切りまでの最後の回答が有効
- 出し直し・リセットで `round` が変わるため、前の回答が遅れて届いても記録しない
- 受付時刻は記録するが、採点には使わない

## APIとメッセージ

型は `src/shared/protocol.ts` の1か所にまとめる。

| API | 内容 | 管理キー |
|---|---|---|
| `GET /api/events/<大会ID>/ws?role=player\|screen\|admin` | WebSocket。状態が変わるたびに役割ごとの状態が届く | 司会は接続後に `auth` を送る |
| `GET /api/events/<大会ID>/state?role=…` | 現在の状態（切断中の確認用）。参加者IDは `X-Participant-Id` | 司会のみ |
| `POST /api/events/<大会ID>/answers` | 回答（切断中の送信用） | 不要 |
| `PUT /api/events/<大会ID>/config` | 大会の設定の読み込み | 必要 |
| `POST /api/events/<大会ID>/commands` | 進行の操作 | 必要 |
| `GET /api/app-version` | 稼働中の版とコミット | 不要 |

- 管理キーは `Authorization: Bearer <ADMIN_KEY>`。URLには載せない
- `auth` を送っていない司会のWebSocketは5本まで。超えると古いものから閉じる
- 回答数などの更新は、スクリーンと司会へ0.5秒に1回までにまとめて送る。参加者へは状態が変わったときと、
  待機中の参加者数の更新（3秒に1回まで）だけを送る
- 残り時間は「残りミリ秒」で送り、端末の時計に頼らない
- 大会のDurable Objectは `locationHint: "apac"` で作る
- 参加者の保存項目はニックネーム・チーム・復帰コードのハッシュだけ。登録のAPIは#3で作り、
  Durable Objectの `addParticipant` を呼ぶ

## 画面の作り方

| 場所 | 内容 |
|---|---|
| `src/client/player/`・`src/client/screen/`・`src/client/admin/` | 画面ごとのコード（#5〜#7） |
| `src/client/common/` | 共通部品。接続・再接続・回答の送り直しは `connection.ts` の `connect()` を使う |
| `src/shared/` | サーバーと画面で共有する型と検査 |
| `src/server/scoring.ts` | 集計。進行の仕組みは `computeStandings()` だけを呼ぶ（中身は#8） |

- `src/client/` は `tsc` で `public/build/` へESモジュールのまま出力する（バンドラは使わない）。
  相対importには拡張子 `.js` を付け、HTMLからは `/build/client/…` を `type="module"` で読み込む
- 数値予想の同点決勝の状態とメッセージは#8で追加する

## 1日の使用量の見込み（200人×1時間×20問）

| 内訳 | リクエスト換算 |
|---|---|
| WebSocketの接続（再接続を1人平均10回） | 約2,200 |
| 回答と接続時のあいさつ（受信メッセージは20件で1リクエスト） | 約300 |
| 生存確認の `ping`（20秒ごと。課金対象としても） | 約1,800 |
| 切断中の状態確認（1割の時間が切断中として） | 約700 |
| 司会の操作・締め切りのアラーム | 約100 |

合計は約5,000件で、見込みの約1万件、無料枠の1日10万件に収まる。実測は#9で行う。
