/**
 * サーバーと3画面（参加者・スクリーン・司会）がやりとりする型。型はここだけに置く。
 *
 * - 選択肢の番号は1始まり。`counts`は`counts[0]`が選択肢1の回答数
 * - 時間は端末の時計に頼らないよう「残りミリ秒」で送る
 * - 回答時間は、サーバーの出題時刻から押した瞬間までのミリ秒（`docs/spec.md`の「回答時間」）
 * - 正解（`reveal`・`answer`）は、参加者とスクリーンには`reveal`になるまで送らない
 * - 複数選択・順番選択の回答と正解は、選んだ番号を並べた数字（「回答の番号」。`src/shared/picks.ts`）
 */
import type { CutRule, CutSetting } from "./cut.js";
import type {
  EventConfig,
  EventMode,
  Team,
  TeamJoin,
  TeamScoring,
  TiebreakQuestion,
} from "./config.js";

export type Role = "player" | "screen" | "admin";

export type Phase = "idle" | "question" | "closed" | "reveal" | "ranking";

/** 大会のカラーテーマ。司会が選び、全画面の背景と強調色に使う。先頭が既定 */
export const THEMES = ["navy", "sunset", "forest", "ocean", "wine", "white"] as const;
export type ThemeId = (typeof THEMES)[number];
export const DEFAULT_THEME: ThemeId = "navy";
export const isThemeId = (value: unknown): value is ThemeId =>
  typeof value === "string" && (THEMES as readonly string[]).includes(value);

/**
 * 答え方（#248）。1択の問題には付けない。
 * - `multi`: 複数選択。`count`は選ぶ数（正解の数を伝えない問題は`null`）
 * - `order`: 順番選択。全部の選択肢を並べる
 */
export type PickRule = { kind: "multi"; count: number | null } | { kind: "order" };

export interface TeamInfo {
  name: string;
  color: string;
}

/** 出題中・締め切り・正解発表のあいだ送る問題。正解は含まない。 */
export interface QuestionView {
  /** 出題のたびに増える通し番号。回答に添えて返す */
  round: number;
  /** 第何問か（1始まり） */
  number: number;
  total: number;
  text: string;
  choices: string[];
  /** 選択肢の画像ID（`choices`と同じ並び）。画像の無い問題には付かない */
  images?: (string | null)[];
  /** 複数選択・順番選択の答え方。1択の問題には付かない */
  pick?: PickRule;
  points: number;
  seconds: number;
  /** 正解発表で出す解説があるか。画面が出題中から場所を空けるためで、文章は含まない */
  hasNote: boolean;
  /** 締め切りまで回答を変更できるか */
  allowChange: boolean;
  /** 制限時間の残り */
  remainingMs: number;
  /** 猶予時間の残り。制限時間内は猶予時間の全体 */
  graceRemainingMs: number;
}

/**
 * 問題文と回答時間だけを先に出している問題。選択肢と画像のIDも載せるのは、画面が出さずに読み込んでおくため
 * （開始した瞬間の配信を軽くする）。正解と解説は含まない
 */
export interface StandbyView {
  number: number;
  total: number;
  text: string;
  choices: string[];
  images?: (string | null)[];
  pick?: PickRule;
  points: number;
  seconds: number;
}

export interface RevealView {
  /** 正解の番号。複数選択・順番選択は回答の番号 */
  answer: number;
  note: string | null;
  /**
   * 選択肢ごとの人数。複数選択はその選択肢を選んだ人数、順番選択は1番目からその選択肢の位置まで順番通りに
   * 合っている人数（`src/shared/picks.ts`の`choiceCounts`）
   */
  counts: number[];
  /** 複数選択・順番選択だけ。正解（完全一致）の人数 */
  exact?: number;
  /**
   * 複数選択・順番選択だけ。組み合わせ（並び）ごとの人数の上位（多い順）。正解が上位に入っていなければ
   * 最後に正解を足す。司会には全部
   */
  combos?: { code: number; count: number }[];
  /** `combos`に載らなかった分の、組み合わせの数と人数 */
  others?: { kinds: number; count: number };
  /**
   * 順番選択だけ。司会の操作（`highlight`）で出した位置の数（0〜選択肢の数）。
   * 全部を出すまで`highlightInMs`は`null`
   */
  shown?: number;
  /**
   * 正解を強調して見せるまでの残り。画面はこれが0になるまで正解を目立たせない。
   * `null`は司会の操作（`highlight`）待ち（設定の`revealHighlight`が`manual`）
   */
  highlightInMs: number | null;
}

/** 保存できる効果音の大きさ。Durable ObjectsのSQLiteの1行（2MB）に収める */
export const MAX_SOUND_BYTES = 1536 * 1024;
/**
 * 効果音の種類。`countdown*`は制限時間がその秒数の出題中、`question`は問題を出したとき、
 * `counts`は回答人数が出たとき、`answer`は正解を強調したときに鳴る。
 * `orderAnswer`は順番選択の正解を出したときに`answer`の代わりに鳴る
 */
export const SOUND_KINDS = ["countdown10", "countdown15", "countdown20", "question", "counts", "answer", "orderAnswer"] as const;
export type SoundKind = (typeof SOUND_KINDS)[number];

export const isSoundKind = (value: unknown): value is SoundKind =>
  (SOUND_KINDS as readonly unknown[]).includes(value);

/** カウントダウンの音の秒数。出来事に合わせて鳴らす音は`null` */
export function soundSeconds(kind: SoundKind): number | null {
  return kind.startsWith("countdown") ? Number(kind.slice("countdown".length)) : null;
}

/** 効果音の「0秒になる位置」（音の頭からのミリ秒）の初期値と上限 */
export function defaultSoundZeroMs(kind: SoundKind): number {
  const seconds = soundSeconds(kind);
  return seconds === null ? 0 : seconds * 1000 + 50;
}
export const MAX_SOUND_ZERO_MS = 60_000;
/** 効果音の応答で、「0秒になる位置」を返すヘッダー */
export const SOUND_ZERO_HEADER = "X-Sound-Zero-Ms";

/** 登録してある効果音の種類 */
export interface SoundListResult {
  ok: true;
  sounds: SoundKind[];
}

export interface SoundZeroRequest {
  zeroMs: number;
}

/** 正解発表で、選択肢ごとの人数だけを見せる時間。このあと`revealDelaySeconds`の間を置く */
export const REVEAL_COUNTS_MS = 1500;

/**
 * 同点決勝（数値予想問題）。出題中・締め切り・正解発表のあいだ送る。
 * この間は`question`と`reveal`が`null`になる。
 */
export interface TiebreakView {
  /** 通常の問題と共通の通し番号。回答に添えて返す */
  round: number;
  /** 数値予想問題の番号（1始まり） */
  number: number;
  text: string;
  unit: string | null;
  seconds: number;
  allowChange: boolean;
  remainingMs: number;
  graceRemainingMs: number;
  /** 決着させる順位と人数（チーム戦ではチームの数。対象はチーム） */
  groups: { rank: number; count: number }[];
  /** `phase`が`reveal`のときだけ。参加者には、司会の操作（`highlight`）を待つ間も`null` */
  result: TiebreakResult | null;
}

export interface TiebreakResult {
  answer: number;
  /** 正解と順位を見せるまでの残り。`RevealView.highlightInMs`と同じ扱い（`null`は司会の操作待ち） */
  highlightInMs: number | null;
  /** 出題前の同点の組ごと。`rank`はその組が並んでいた順位 */
  groups: {
    rank: number;
    count: number;
    /** 正解に近い順。参加者とスクリーンには先頭の`rankingSize`人まで */
    entries: TiebreakEntry[];
  }[];
}

export interface TiebreakEntry {
  /** この問題で決まった順位 */
  rank: number;
  /** 個人戦はニックネーム、チーム戦はチーム名 */
  nickname: string;
  /** チーム戦のチームの色。個人戦では`null` */
  color: string | null;
  /** チーム戦で予想を送った人のニックネーム。個人戦・未回答は`null` */
  by: string | null;
  /** 未回答は`null` */
  value: number | null;
}

export interface RankingEntry {
  rank: number;
  nickname: string;
  teamName: string | null;
  score: number;
  /** 正解した問題数 */
  correct: number;
  /**
   * 正解した問題の回答時間の合計（ミリ秒）。同点を回答時間で分ける大会では順位にも使う。
   * 記録の無い正解がある人と、古いサーバーからは届かない
   */
  time?: number;
  /** 足切りで脱落した人。勝ち残っている人には付かない */
  eliminated?: true;
}

export interface TeamRankingEntry {
  rank: number;
  name: string;
  color: string;
  score: number;
  members: number;
}

export interface RankingView {
  /** 個人の順位。1チーム1回答の大会では空（チームの順位だけ） */
  entries: RankingEntry[];
  /** 個人戦では`null` */
  teams: TeamRankingEntry[] | null;
  /** 全問の正解発表が済んでいれば`true`（途中経過は`false`） */
  final: boolean;
}

/** 発表した足切りの結果 */
export interface CutView {
  /** 第何セクションか（1始まり） */
  section: number;
  /** セクションの問題の範囲（両端を含む番号） */
  from: number;
  to: number;
  /** セクションの満点 */
  max: number;
  rule: CutRule;
  /** 通過に必要だったセクションの得点 */
  minScore: number;
  survivors: number;
  eliminated: number;
}

/** 司会が今から行える足切り */
export interface CutCandidate {
  section: number;
  from: number;
  /** 区切る問題（最後に正解を発表した問題）。`cut`に添えて送る */
  to: number;
  max: number;
  /** いま勝ち残っている人の、セクションの得点。並びに意味はない */
  scores: number[];
  /** 設定でこの問題の後に置いた区切り。置いていなければ`null` */
  planned: CutSetting | null;
}

/**
 * 操作説明（遊び方）。待機中に司会が`intro`を送ると、スクリーンと参加者の画面に出す。
 * 文面は大会の設定で出し分ける（`src/client/common/intro.ts`）
 */
export interface IntroView {
  /** 締め切りまで回答を変更できるか */
  allowChange: boolean;
  /** 順位の決め方。個人戦は`individual` */
  scoring: "individual" | TeamScoring;
  /** 次に出す問題の番号。出せる問題が残っていなければ`null` */
  next: number | null;
}

interface BaseState {
  /** 配っているアプリの版（`package.json`）。開いたままの画面が古くなったことに気付くためのもの */
  version?: string;
  phase: Phase;
  /** 設定がアップロードされているか */
  configured: boolean;
  /** 大会のデータを削除した後は`true`。設定を読み込むと無くなる */
  ended?: boolean;
  title: string;
  mode: EventMode;
  /** チーム戦の参加方法（個人戦では`url`） */
  teamJoin: TeamJoin;
  /** 待機中のスクリーンに参加用のQRコードを出すか */
  screenQr: boolean;
  /** カラーテーマ。古いサーバーからは届かないので、無ければ既定として扱う */
  theme?: ThemeId;
  participantCount: number;
  /** 1チーム1回答の大会。回答・正解発表の内訳・順位はチーム単位で数える */
  sharedAnswer: boolean;
  /** スクリーンのランキングと参加者の画面に回答時間を出す（設定の`showAnswerTime`）。古いサーバーからは届かない */
  showAnswerTime?: boolean;
  /** 回答できる数。回答数の分母に使う（参加者数。1チーム1回答では参加者のいるチームの数） */
  answerTargets: number;
  question: QuestionView | null;
  /** `phase`が`reveal`のときだけ。参加者には、司会の操作（`highlight`）を待つ間も`null` */
  reveal: RevealView | null;
  /** 参加者・スクリーンでは`phase`が`ranking`のときだけ */
  ranking: RankingView | null;
  /** 同点決勝の問題を出している間だけ */
  tiebreak: TiebreakView | null;
  /**
   * 操作説明を映している間だけ（`phase`は`idle`のまま）。前の版へ戻しても
   * 待機として読めるように、段階は足さずに待機中の印にしている
   */
  intro: IntroView | null;
  /**
   * 足切りの結果を映している間だけ（`phase`は`idle`のまま。操作説明と同じ作り）。
   * 古いサーバーからは届かない
   */
  cut?: CutView | null;
  /**
   * 問題だけを先に出している間だけ（`phase`は`idle`のまま。操作説明と同じ作り）。
   * 古いサーバーからは届かない
   */
  standby?: StandbyView | null;
}

export interface PlayerSelf {
  nickname: string;
  team: TeamInfo | null;
  /** 今の問題に記録されている回答（1チーム1回答ではチームの回答） */
  answer: number | null;
  /** 今の問題の自分の回答時間（ミリ秒）。1チーム1回答・未回答・古いサーバーでは`null`か無し */
  answerTime?: number | null;
  /** 1チーム1回答の大会で、チームの回答と押した人。まだ無ければ`null` */
  teamAnswer: { choice: number; nickname: string; mine: boolean } | null;
  /**
   * 今の同点決勝の対象なら、記録されている予想値。対象でなければ`null`。
   * チーム戦ではチームの予想（チームで1つ）と、送った人（`mine`は自分が送った）
   */
  tiebreak: { value: number | null; by: { nickname: string; mine: boolean } | null } | null;
  /**
   * 自分の順位。`reveal`・`ranking`で、集計に含まれていれば入る（`reveal`で司会の操作を待つ間は`null`）。
   * 1チーム1回答ではチームの順位（`total`はチームの数）
   */
  standing: { rank: number; total: number; score: number; correct: number; time?: number } | null;
  /** 足切りで脱落していて、観戦だけができる */
  eliminated?: boolean;
  /** 足切りの結果を映している間の、自分のセクションの得点。発表より後に登録した人は`null` */
  sectionScore?: number | null;
}

export interface PlayerState extends BaseState {
  role: "player";
  /** 参加者IDが未登録・無効なら`null`（登録画面を出す） */
  me: PlayerSelf | null;
  /** 登録画面にチーム名を出すためのもの。`me`があるときは空 */
  teams: Team[];
}

export interface ScreenState extends BaseState {
  role: "screen";
  /** 参加用のQRコードに使う */
  teams: Team[];
  /** チームごとの参加人数（`teams`と同じ順）。チーム戦の待機中だけ入り、それ以外は空 */
  teamCounts: number[];
  /** 今の問題の回答数 */
  answeredCount: number;
}

export interface AdminQuestion {
  number: number;
  text: string;
  choices: string[];
  images?: (string | null)[];
  pick?: PickRule;
  answer: number;
  points: number;
  seconds: number;
  note: string | null;
  answeredCount: number;
  asked: boolean;
  revealed: boolean;
}

export interface AdminTiebreakQuestion extends TiebreakQuestion {
  number: number;
  asked: boolean;
  /** 結果が順位に反映されている */
  revealed: boolean;
  /** 順位に反映した順（0始まり。反映していなければ-1）。出し直すと、これより後の結果も取り消す */
  resultOrder: number;
}

export interface AdminState extends BaseState {
  role: "admin";
  /** この大会のアクセスキーが決まっているか */
  hasAccessKey: boolean;
  /** 管理キーで開いていて、アクセスキーを決める・変えることができる */
  canSetAccessKey: boolean;
  /**
   * アクセスキーで入った画面にだけ入る通行証。以後はキーの代わりに送る
   * （失敗回数の制限を受けない。キーを変えると使えなくなる）
   */
  accessPass: string | null;
  teams: Team[];
  /** つながっている画面の数 */
  connections: Record<Role, number>;
  /**
   * 効果音を鳴らしている画面の数。`admin`は受け取る端末自身を除く（WebSocketで受けた場合。
   * HTTPで取り直した状態では全数）。スクリーンの小窓は数えない
   */
  soundOn: SoundOn;
  answeredCount: number;
  /** ランキング・待機の前に映していた問題（締め切り・正解発表）へ`resume`で戻せる */
  resumable: boolean;
  /** 設定の「正解の強調」。締め切り後のボタンの説明を出し分ける */
  revealHighlight: "auto" | "manual";
  /**
   * 今の問題の正解と、選択肢ごとの回答数。複数選択・順番選択では、正解の人数と
   * 組み合わせ（並び）ごとの人数（全部・多い順）も
   */
  current: { answer: number; counts: number[]; exact?: number; combos?: { code: number; count: number }[] } | null;
  /** 現在の順位（状態によらず送る） */
  ranking: RankingView;
  questions: AdminQuestion[];
  tiebreakQuestions: AdminTiebreakQuestion[];
  /** 同点決勝が必要な順位と、その順位の人（チーム戦ではチーム。`color`はチームの色） */
  ties: { rank: number; members: { name: string; color: string | null }[] }[];
  /** 今から足切りできる区切り。できないときは`null` */
  cutting?: CutCandidate | null;
  /** 発表済みの最後の足切り。まだ無ければ`null` */
  lastCut?: CutView | null;
  /** 出題中の同点決勝の対象と予想値。`rank`は出題前の順位。項目は`TiebreakEntry`と同じ */
  tiebreakGuesses:
    | { rank: number; nickname: string; color: string | null; by: string | null; value: number | null }[]
    | null;
}

export type EventState = PlayerState | ScreenState | AdminState;

/**
 * 回答の返事。
 * - `accepted`: 記録した（同じ`answerId`の送り直しもこれになる）
 * - `already`: 先に別の回答が記録されている（変更不可の大会）
 * - `closed`: 受付時間外。または出し直し・リセットで`round`が古い
 * - `unknown`: 参加者IDが無効
 * - `ineligible`: 同点決勝の対象ではない
 */
export type AnswerStatus = "accepted" | "already" | "closed" | "unknown" | "ineligible";

export interface AnswerResult {
  answerId: string;
  round: number;
  status: AnswerStatus;
  /** サーバーに記録されている選択肢 */
  choice: number | null;
  /** サーバーに記録されている予想値（同点決勝の回答の返事だけ） */
  value?: number | null;
}

/**
 * 回答時間の計測に、回答へ添えて送る値（通常の問題だけ）。サーバーは
 * 受け付けた時刻 − 出題した時刻 − `heldMs` − `rttMs`÷2 を回答時間として記録する。
 * 付いていなければ、受け付けた時刻までを回答時間にする
 */
export interface AnswerTiming {
  /** 押してから、この送信までの時間（切断中の待ちと送り直しを含む） */
  heldMs?: number;
  /** 直近に測った往復時間（`ping`から`pong`まで）。上りの遅れの見積もりに半分を使う */
  rttMs?: number;
}

/** 回答時間の見積もりに使う往復時間の上限。大きすぎる値で回答時間を縮めさせない */
export const MAX_RTT_MS = 3000;

export type AnswerInput = {
  /** 端末で作る一意のID。届くまで同じIDで送り直す */
  answerId: string;
  round: number;
} & (
  /** 選択肢の番号。複数選択・順番選択は回答の番号（`src/shared/picks.ts`） */
  | { choice: number; value?: undefined }
  /** 同点決勝の予想値 */
  | { value: number; choice?: undefined }
);

/** 予想値と数値予想問題の正解の上限（絶対値） */
export const GUESS_LIMIT = 1_000_000_000;

/**
 * 参加者画面の世代。古いファイルのままの画面を見分けて読み込み直させるために`hello`で送る。
 * 古い画面が扱えない配信を足したら上げて、サーバーの判定も直す
 */
export const CLIENT_GENERATION = 1;

/** 効果音を鳴らしている画面の数 */
export interface SoundOn {
  screen: number;
  admin: number;
}

/**
 * WebSocket（`/api/events/<大会ID>/ws?role=<Role>`）で画面が送るもの。
 * 参加者は`hello`、司会は`auth`を最初に送ると状態が届く。スクリーンは何も送らなくてよい。
 * これとは別に、生存確認の文字列`ping`には`pong`が返る。
 */
export type ClientMessage =
  /** `client`は画面の世代（`CLIENT_GENERATION`）。無ければ古いファイルのままの画面とみなす */
  | { type: "hello"; participantId: string | null; client?: number }
  | { type: "auth"; key: string }
  | ({ type: "answer" } & AnswerInput & AnswerTiming)
  /** スクリーン（小窓を除く）と司会のみ。効果音のオン・オフ。切り替えたときと、つなぐたびに最初の状態を受けてから送る */
  | { type: "sound"; on: boolean };

export type ServerMessage =
  | { type: "state"; state: EventState }
  | { type: "answerResult"; result: AnswerResult }
  | { type: "error"; code: "unauthorized" | "not_found" | "bad_message" };

/** 管理キーが違うときにサーバーがソケットを閉じるコード */
export const CLOSE_UNAUTHORIZED = 4401;

/** 作成されていない大会につないだときにサーバーがソケットを閉じるコード */
export const CLOSE_NOT_FOUND = 4404;

/**
 * `POST /api/events`の応答。大会IDとアクセスキーはサーバーが決める。
 * アクセスキーを返すのはこの時だけ（サーバーはハッシュしか持たない）。
 * `admin`は管理キーを送って通ったか（画面は管理キーで開く）
 */
export type CreateEventResult =
  | { ok: true; eventId: string; accessKey: string; admin: boolean }
  | { ok: false; error: string };

/**
 * 大会の台帳に残す、大会ごとの要約。値は最後に司会が操作した時点のもの。
 * 設定が無い間は`title`が`null`。データを削除した大会は、台帳が削除前の大会名・人数を残す
 */
export interface EventSummaryData {
  /** 作成した時刻。この項目より前に作った大会は`null` */
  createdAt: number | null;
  title: string | null;
  mode: "individual" | "team" | null;
  /** 通常の問題の数（設定が無ければ0） */
  questions: number;
  /** 出題済みの通常の問題の数 */
  asked: number;
  participants: number;
  phase: Phase;
  ended: boolean;
}

/** `GET /api/events`（管理キーのみ）の1件 */
export interface EventSummary extends EventSummaryData {
  eventId: string;
  /** 最後に司会が操作した時刻。操作の前に台帳より前の大会を載せたときは分からないので`null` */
  updatedAt: number | null;
}

/**
 * アクセスの記録の種類。`join`は参加登録、`recover`は復帰、`player`・`screen`・`admin`は各画面の接続
 * （つなぎ直しを含む）、`auth_failed`はキーの間違い
 */
export type AccessKind = "join" | "recover" | "player" | "screen" | "admin" | "auth_failed";

/** 1時間ぶんの件数。IPアドレスや端末の情報は持たない */
export interface AccessCount {
  /** その1時間の始まり */
  hour: number;
  /** 大会ID。大会を指さないキー（管理キー）の間違いは空文字 */
  eventId: string;
  kind: AccessKind;
  count: number;
  /** その1時間で最後に数えた時刻 */
  lastAt: number;
}

/** `GET /api/access`（管理キーのみ） */
export interface AccessLogResult {
  ok: true;
  counts: AccessCount[];
  /** 記録にある大会の大会名。分からない大会は載らない */
  titles: Record<string, string>;
}

/** `GET /api/events`（管理キーのみ）。作成の新しい順 */
export interface EventListResult {
  ok: true;
  events: EventSummary[];
}

/** `GET /api/events/<大会ID>/config`（司会のキーが必要。正解を含む） */
export interface ConfigResponse {
  ok: true;
  /** 保存してある設定。読み込む前と、データを削除した後は`null` */
  config: EventConfig | null;
  /** 今は保存できない理由 */
  blocked: string | null;
}

/** `POST /api/events/<大会ID>/commands`（管理キーが必要） */
export type AdminCommand =
  /** `number`を省くと次の問題 */
  | { type: "open"; number?: number }
  /** 問題文と回答時間だけを出す（選択肢は出さず、回答も受け付けない）。`number`を省くと次の問題 */
  | { type: "ready"; number?: number }
  /** 問題だけを出している問題の、選択肢を出して出題する。`number`が今出している問題と違えば断る */
  | { type: "start"; number: number }
  /** 同点決勝を出す。`number`を省くと次の数値予想問題。締め切り・正解発表は通常と同じ操作 */
  | { type: "openTiebreak"; number?: number }
  | { type: "close" }
  | { type: "reveal" }
  /**
   * 正解を強調する（`revealHighlight`が`manual`の大会の正解発表中）。
   * 順番選択の問題では大会の設定によらず、押すたびに次の位置を出す（最後の2つは同時）。
   * `shown`は順番選択だけ。送った画面が見ていた「出した位置の数」で、サーバーの数と違えば何もしない
   * （2台の司会や押し直しで、1回の意図が2段階進まないように）
   */
  | { type: "highlight"; shown?: number }
  | { type: "ranking" }
  | { type: "idle" }
  /** 操作説明（遊び方）を映す。出題中以外で使え、状態は待機になる */
  | { type: "intro" }
  /** ランキング・待機へ切り替える前の問題（締め切り・正解発表）の画面へ戻す */
  | { type: "resume" }
  /** 第`after`問までをセクションとして区切り、条件に届かない人を脱落させて結果を映す */
  | { type: "cut"; after: number; rule: CutRule }
  /** 最後の足切り（第`section`セクション）を取り消す */
  | { type: "uncut"; section: number }
  /** 最後の足切りの結果を、もう一度映す */
  | { type: "showCut" }
  /** カラーテーマを変える。どの段階でも使える */
  | { type: "theme"; theme: ThemeId }
  | { type: "resetAnswers" }
  | { type: "resetAll" };

/** `GET /api/events/<大会ID>/players`（司会のキーが必要。正解を含む） */
export interface PlayersResult {
  ok: true;
  /** 正解発表が済んだ通常の問題（番号順）。正誤と率はこれだけで数える */
  questions: Pick<AdminQuestion, "number" | "text" | "choices" | "images" | "pick" | "answer">[];
  /** 登録順。参加者IDは本人になりすませるので載せない */
  players: PlayerResult[];
}

export interface PlayerResult {
  /** 登録順の番号（1始まり）。同じニックネームがあるので、行はこれで区別する */
  no: number;
  nickname: string;
  teamName: string | null;
  /** 同点決勝まで反映した順位。1問も発表していない間は`null` */
  rank: number | null;
  score: number;
  /** `questions`と同じ並びの回答。未回答は`null` */
  choices: (number | null)[];
  /** `questions`と同じ並びの回答時間（ミリ秒）。未回答・記録の無い回答は`null`。古いサーバーからは届かない */
  times?: (number | null)[];
  /** 正解した問題の回答時間の合計（ミリ秒）。記録の無い正解があれば届かない */
  time?: number;
}

/** `GET /api/events/<大会ID>/export?kind=…`（管理キーが必要）で書き出すCSV */
export type ExportKind = "ranking" | "teams" | "answers";

/** `PUT /api/events/<大会ID>/access-key`（管理キーが必要） */
export interface AccessKeyRequest {
  /** 空白を除く半角の英数字・記号で4〜64文字 */
  accessKey: string;
}

/** 画像1枚の上限。画面はこれより小さく縮小してから送る */
export const MAX_IMAGE_BYTES = 200 * 1024;

/** `POST /api/events/<大会ID>/images`（司会のキーが必要。本文はJPEG）の応答 */
export type ImageUploadResult = { ok: true; id: string } | { ok: false; error: string };

/** 管理APIの応答。失敗は`error`に画面へ出せる日本語が入る */
export type ApiResult = { ok: true } | { ok: false; error: string; details?: string[] };

/** `POST /api/events/<大会ID>/participants`（参加登録） */
export interface RegisterRequest {
  /** 端末で作る一意のID。同じニックネームの送り直しには同じものを使う */
  requestId: string;
  nickname: string;
  /** 参加URLのチームコード。個人戦では使わない */
  teamCode: string | null;
}

/** `POST /api/events/<大会ID>/recover`（ニックネームと復帰コードで戻る） */
export interface RecoverRequest {
  nickname: string;
  code: string;
}

/** 登録と復帰の応答。成功すると、同じ内容を持つCookieも発行される */
export type JoinResult =
  | { ok: true; participantId: string; nickname: string; recoveryCode: string }
  | { ok: false; error: string };

/** AIで作る問題の難しさ */
export type AiDifficulty = "easy" | "normal" | "hard";
/** AIで作る問題の形式。`choice4`は4択、`marks`は〇×、`mixed`は両方 */
export type AiStyle = "choice4" | "marks" | "mixed";

/** `POST /api/events/<大会ID>/ai-questions`（管理キーだけ） */
export interface AiQuestionsRequest {
  /** 1〜100文字 */
  theme: string;
  /** 1〜10問 */
  count: number;
  difficulty: AiDifficulty;
  style: AiStyle;
  /** 重ならないように伝える、下書きにある問題文 */
  avoid?: string[];
}

/** AIが作った問題の候補。選択肢の番号は1始まり */
export interface AiQuestion {
  q: string;
  choices: string[];
  answer: number;
  note: string | null;
}

export type AiQuestionsResult = { ok: true; questions: AiQuestion[] } | { ok: false; error: string };

/** `GET /api/events/<大会ID>/ai-questions`。管理キーなら200。`configured`はAIのキーが登録済みか */
export interface AiStatusResult {
  ok: true;
  configured: boolean;
}
