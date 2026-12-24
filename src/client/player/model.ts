/**
 * 参加者画面で「何を出すか」の判定。テストできるように、DOMには触れない。
 */
import { decodePicks, encodePicks } from "../../shared/picks.js";
import {
  GUESS_LIMIT,
  type AnswerInput,
  type AnswerResult,
  type EventState,
  type PickRule,
  type PlayerState,
} from "../../shared/protocol.js";

/** 今の端末が把握している、サーバーに記録された回答。 */
export type Receipt = Pick<AnswerResult, "round" | "status" | "choice" | "value">;

/**
 * ページを開いた後に新しい版が配られたか。開いたままの画面は古いコードで動き続け、
 * 後から足した表示（選択肢の画像など）が出ないため、読み込み直しの判定に使う。
 * `loaded`は、このページが最初に受け取った状態の版。
 */
export function outdated(loaded: string | undefined, state: Pick<EventState, "version">): boolean {
  return loaded !== undefined && state.version !== undefined && state.version !== loaded;
}

/**
 * 受付後は参加者へ状態が配られないため、回答の返事を覚えておく。
 * 後から届いた状態に回答が載っていれば、そちらが新しい。
 */
export function receiptFromState(state: PlayerState, current: Receipt | null): Receipt | null {
  const value = state.me?.tiebreak?.value ?? null;
  if (state.tiebreak && value !== null) {
    return { round: state.tiebreak.round, status: "accepted", choice: null, value };
  }
  const choice = state.me?.answer ?? null;
  if (!state.question || choice === null) return current;
  return { round: state.question.round, status: "accepted", choice };
}

/**
 * - `sending`: 返事を待っている
 * - `sent`: サーバーに記録された
 * - `late`: 締め切りに間に合わなかった（`choice`が残っていれば、変更だけが間に合わなかった）
 */
export type Delivery = "none" | "sending" | "sent" | "late";

export interface AnswerView {
  /** 強調する選択肢 */
  choice: number | null;
  delivery: Delivery;
  /** ボタンを押せるか */
  canAnswer: boolean;
}

export function answerView(
  state: PlayerState,
  pending: AnswerInput | null,
  receipt: Receipt | null,
  remainingMs: number,
): AnswerView {
  const round = state.question?.round;
  const sending = pending?.round === round ? pending : null;
  const reply = receipt?.round === round ? receipt : null;
  const recorded = reply?.choice ?? state.me?.answer ?? null;
  const delivery: Delivery = sending
    ? "sending"
    : reply?.status === "closed"
      ? "late"
      : recorded !== null
        ? "sent"
        : "none";

  return {
    choice: sending?.choice ?? recorded,
    delivery,
    // 猶予時間は、押した回答が届くのを待つためのもの。制限時間が過ぎたら押せなくする
    canAnswer:
      state.phase === "question" &&
      // 足切りで脱落した人は観戦だけ
      !state.me?.eliminated &&
      remainingMs > 0 &&
      delivery !== "late" &&
      (delivery === "none" || state.question?.allowChange === true),
  };
}

/**
 * 出題中の、回答が送れているかの印（#292）。
 * - `unsent`: まだ何も送っていない
 * - `changed`: 送った後に自分で選び直して、まだ送り直していない
 * - `sending`: 返事を待っている
 * - `sent`: 送れている
 * - `null`: 印を出さない（締め切り後・観戦中など）
 */
export type AnswerMark = "unsent" | "changed" | "sending" | "sent" | null;

/**
 * `changed`は「自分で選び直して、記録と違う」とき。1チーム1回答では他の人の送信でも画面の選び方と
 * 記録が食い違うため、違いだけでは決めない
 */
export function answerMark(
  phase: PlayerState["phase"],
  view: Pick<AnswerView, "delivery" | "canAnswer">,
  remainingMs: number,
  changed: boolean,
): AnswerMark {
  if (phase !== "question" || remainingMs <= 0 || view.delivery === "late") return null;
  if (view.delivery === "none") return view.canAnswer ? "unsent" : null;
  if (view.canAnswer && changed) return "changed";
  return view.delivery;
}

export interface GuessView {
  value: number | null;
  delivery: Delivery;
  canAnswer: boolean;
}

/** 同点決勝の予想値の状態。考え方は`answerView`と同じ */
export function guessView(
  state: PlayerState,
  pending: AnswerInput | null,
  receipt: Receipt | null,
  remainingMs: number,
): GuessView {
  const round = state.tiebreak?.round;
  const sending = pending?.round === round ? pending : null;
  const reply = receipt?.round === round ? receipt : null;
  const recorded = reply?.value ?? state.me?.tiebreak?.value ?? null;
  const delivery: Delivery = sending
    ? "sending"
    : reply?.status === "closed"
      ? "late"
      : recorded !== null
        ? "sent"
        : "none";

  return {
    value: sending?.value ?? recorded,
    delivery,
    canAnswer:
      !!state.me?.tiebreak &&
      state.phase === "question" &&
      remainingMs > 0 &&
      delivery !== "late" &&
      (delivery === "none" || state.tiebreak?.allowChange === true),
  };
}

/** 入力された予想値。全角の数字や桁区切りも受け付ける。数値でなければ`null` */
export function parseGuess(text: string): number | null {
  const normalized = text.normalize("NFKC").replace(/[,\s]/g, "").replace(/[−ー]/g, "-");
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(normalized)) return null;
  const value = Math.round(Number(normalized) * 1e6) / 1e6;
  return Math.abs(value) <= GUESS_LIMIT ? value : null;
}

export type ScreenName =
  | "message"
  | "register"
  | "recover"
  | "code"
  | "idle"
  | "intro"
  | "cut"
  | "standby"
  | "question"
  | "reveal"
  | "tiebreak"
  | "ranking";

export interface ScreenInput {
  state: PlayerState | null;
  /** 端末に参加者の保存があるか */
  hasIdentity: boolean;
  teamCode: string | null;
  recovering: boolean;
  showingCode: boolean;
  /** スクリーンより先に正解が分からないように、正解発表の表示を待っている */
  holdingReveal?: boolean;
  /** 作成されていない大会のURLを開いた */
  missing?: boolean;
}

export function screenOf(input: ScreenInput): { name: ScreenName; message: string } {
  const { state, hasIdentity, teamCode } = input;
  const only = (name: ScreenName, message = "") => ({ name, message });

  if (input.missing) return only("message", "大会がありません。QRコードを読み取り直してください。");
  // 削除した大会。端末に保存が残っていても、接続中や復帰コードの表示にしない
  if (state?.ended) return only("message", "この大会は終了しました");
  if (hasIdentity && input.showingCode) return only("code");
  if (!state || (hasIdentity && !state.me)) return only("message", "接続中…");
  if (!state.configured) {
    return only("message", "準備中です。始まるまで、このままお待ちください。");
  }
  if (!hasIdentity) {
    if (input.recovering) return only("recover");
    if (state.mode === "team") {
      // 共通のQRコードで開いたら、登録画面でチームを選ぶ
      if (teamCode === null) {
        return state.teamJoin === "select"
          ? only("register")
          : only("message", "チームのQRコードを読み取ってください");
      }
      if (!state.teams.some((team) => team.code === teamCode)) {
        return only("message", "このチームのURLは使えません。QRコードを読み取り直してください");
      }
    }
    return only("register");
  }
  if (state.phase === "ranking") return only("ranking");
  if (state.phase !== "idle" && state.tiebreak) return only("tiebreak");
  if (state.phase === "reveal" && state.question && state.reveal && (!input.holdingReveal || orderRevealing(state))) {
    return only("reveal");
  }
  if (state.phase !== "idle" && state.question) return only("question");
  if (state.intro) return only("intro");
  if (state.cut && state.me) return only("cut");
  if (state.standby) return only("standby");
  return only("idle");
}

/**
 * 正解発表を観戦として出すか。脱落した人でも、回答が残っている問題（脱落したセクションの問題へ
 * 司会が戻したとき）は自分の正誤を出す。脱落した後の問題には回答できない
 */
export const watchingReveal = (me: PlayerState["me"]): boolean => me?.eliminated === true && me.answer === null;

export type Verdict = "correct" | "wrong" | "unanswered";

export function cutScoreLabel(section: number): string {
  // 出す得点は前の足切りより後の分だけなので、2回目以降は累計と読めない言い方にする
  return section === 1 ? "第1回の足切りまでの得点" : `第${section - 1}回の足切りの後の得点`;
}

export function verdict(answer: number, choice: number | null): Verdict {
  if (choice === null) return "unanswered";
  return choice === answer ? "correct" : "wrong";
}

/** 順番選択の正解を、司会が1つずつ出している途中か。この間は出した位置まで見せる */
export function orderRevealing(state: PlayerState): boolean {
  const { question, reveal } = state;
  return (
    question?.pick?.kind === "order" &&
    reveal?.shown !== undefined &&
    reveal.shown < question.choices.length
  );
}

/**
 * 複数選択・順番選択で、選択肢を押したときの選び方。
 * - 複数選択: 押すと選び、もう一度押すと外す。選ぶ数が決まっていれば、それより多くは選べない
 * - 順番選択: 押した順に並べる。選んだものをもう一度押すと外し、後ろの順番が繰り上がる
 */
export function togglePick(rule: PickRule, picks: readonly number[], choice: number): number[] {
  if (picks.includes(choice)) return picks.filter((pick) => pick !== choice);
  if (rule.kind === "multi" && rule.count !== null && picks.length >= rule.count) return [...picks];
  return [...picks, choice];
}

export interface PickView {
  /** 「回答を送信する」を押せる数だけ選んでいる */
  complete: boolean;
  /** あといくつ選ぶか。決まっていなければ`null` */
  remaining: number | null;
  /** 送る回答の番号（複数選択は小さい順） */
  code: number;
}

/** 選んでいる番号から、送れるかを決める。`count`は選択肢の数 */
export function pickView(rule: PickRule, picks: readonly number[], count: number): PickView {
  const required = rule.kind === "order" ? count : rule.count;
  const sorted = rule.kind === "order" ? [...picks] : [...picks].sort((a, b) => a - b);
  return {
    complete: required === null ? picks.length >= 1 : picks.length === required,
    remaining: required === null ? null : Math.max(0, required - picks.length),
    code: encodePicks(sorted),
  };
}

/** 回答の番号を、選んだ番号の並びにする（未回答は空） */
export const picksOf = (code: number | null): number[] => (code === null ? [] : decodePicks(code));
