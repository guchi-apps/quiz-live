/** 司会用画面の判定。テストできるようにDOMに触れない。 */
import type {
  AdminCommand,
  AdminState,
  AdminTiebreakQuestion,
  CutCandidate,
  CutView,
  QuestionView,
  ScreenState,
  StandbyView,
} from "../../shared/protocol.js";
import { cutCounts, type CutRule } from "../../shared/cut.js";
import { nextQuestionNumber } from "../../shared/next.js";
import type { KeyValueStore } from "../common/connection.js";
import { revealStats } from "../screen/logic.js";
import { decodePicks, nextOrderShown } from "../../shared/picks.js";

/**
 * 今の問題の正解率と正解した人数。回答が無い・同点決勝のときは`null`。
 * スクリーンの正解発表と同じ値を読み上げられるよう、計算はスクリーンのものを使う
 */
export function correctRate(state: AdminState): { percent: number; count: number } | null {
  if (state.tiebreak || !state.current) return null;
  const { counts, answer, exact } = state.current;
  // 複数選択・順番選択は、完全に正解した人数で数える
  if (exact !== undefined) {
    // 司会には組み合わせが全部届くので、その合計が回答の数（1チーム1回答ならチームの数）
    const answered = (state.current.combos ?? []).reduce((sum, combo) => sum + combo.count, 0);
    return answered === 0 ? null : { percent: Math.round((exact / answered) * 100), count: exact };
  }
  const { rate } = revealStats(counts, answer);
  return rate === null ? null : { percent: rate, count: counts[answer - 1] ?? 0 };
}

/**
 * 順番選択の正解発表で、次に出す位置（#248）。全部を出し終えたか順番選択でなければ`null`。
 * `to`まで出す。最後の2つは同時に出す（`nextOrderShown`）
 */
export function orderStep(state: AdminState): { from: number; to: number; count: number } | null {
  if (state.phase !== "reveal" || state.tiebreak || state.question?.pick?.kind !== "order" || !state.reveal) return null;
  const count = state.question.choices.length;
  const from = state.reveal.shown ?? 0;
  if (from >= count) return null;
  return { from, to: nextOrderShown(from, count), count };
}

/** サーバーが次に出す問題の番号。残りが無ければ`null` */
export function nextNumber(state: AdminState): number | null {
  const asked = state.questions.filter((q) => q.asked).map((q) => q.number);
  return nextQuestionNumber(state.questions.length, asked, state.lastCut?.to ?? 0);
}

/** 一覧で選んだ「次に出す問題」を、今の状態に合わせる。出せなくなっていれば`null` */
export function pickedNumber(state: AdminState, picked: number | null): number | null {
  if (picked === null || picked > state.questions.length || picked <= (state.lastCut?.to ?? 0)) return null;
  // その問題を出したら、選んだ役目は終わり
  if (picked === state.standby?.number) return null;
  if (state.phase === "question" && picked === state.question?.number) return null;
  return picked;
}

/**
 * 問題のカードが普段出す問題の番号（今の問題、無ければ次に出る問題）。
 * 同点決勝の間と、全問を出して問題が出ていないときは`null`
 */
export function homeNumber(state: AdminState): number | null {
  return state.tiebreak ? null : (state.question?.number ?? state.standby?.number ?? nextNumber(state));
}

/** カードで他の問題を見ている番号を、今の状態に合わせる。普段の表示なら`null` */
export function browsingNumber(state: AdminState, browsing: number | null): number | null {
  if (browsing === null || browsing > state.questions.length) return null;
  return browsing === homeNumber(state) ? null : browsing;
}

/**
 * 矢印で前後の問題へ移った先（`browsingNumber`と同じ表し方）。移れなければ`undefined`。
 * 普段の表示に番号が無いときは、最後の問題の次にあるものとする
 */
export function stepBrowsing(
  state: AdminState,
  browsing: number | null,
  step: -1 | 1,
): number | null | undefined {
  const total = state.questions.length;
  const home = homeNumber(state);
  const target = (browsing ?? home ?? total + 1) + step;
  if (target === (home ?? total + 1)) return null;
  return target >= 1 && target <= total ? target : undefined;
}

export interface MainAction {
  command: AdminCommand;
  label: string;
  sub: string;
  /** 選択肢を出して開始する（押すとすぐ回答の受付が始まり戻せない）。他と色を分ける */
  go?: boolean;
  /** 問題文と回答時間だけを出す */
  ready?: boolean;
}

/** 今押すべきボタン。無ければ`null`。`picked`は一覧で「次に出す」に選んだ問題 */
export function mainAction(state: AdminState, picked: number | null = null): MainAction | null {
  if (!state.configured) return null;
  const next = picked ?? nextNumber(state);
  // 選んでいなければ番号は指定しない。古い画面から押しても、出題済みの問題を指さないように
  const ready: MainAction | null =
    next === null
      ? null
      : {
          command: picked === null ? { type: "ready" } : { type: "ready", number: picked },
          label: `第${next}問を出す（問題だけ）`,
          sub: "選択肢とカウントダウンは、次に押すまで始まりません",
          ready: true,
        };

  switch (state.phase) {
    case "question":
      return {
        command: { type: "close" },
        label: "締め切る",
        sub: "猶予時間が終わると自動で締め切ります",
      };
    case "closed":
      return revealAction(state);
    case "reveal":
      if (awaitingHighlight(state)) {
        const step = orderStep(state);
        if (step) {
          const correct = decodePicks(state.reveal!.answer);
          const names = correct
            .slice(step.from, step.to)
            .map((pick) => state.question!.choices[pick - 1] || `選択肢${pick}`);
          return {
            command: { type: "highlight", shown: step.from },
            label: step.to - step.from >= 2 ? `残り${step.to - step.from}つを出す` : `${step.to}番目を出す`,
            sub: `${names.join("・")}をスクリーンに出します`,
          };
        }
        return {
          command: { type: "highlight" },
          label: "正解を出す",
          sub: "スクリーンと参加者の画面で正解が光ります",
        };
      }
      return ready ?? lastAction(state);
    case "idle":
      if (state.standby && (picked === null || picked === state.standby.number)) {
        return {
          command: { type: "start", number: state.standby.number },
          label: "選択肢を出してスタート",
          sub: `第${state.standby.number}問・カウントダウンと回答の受付が始まります`,
          go: true,
        };
      }
      // まだ1問も出していなければ、先に遊び方を映す
      if (!state.intro && !state.standby && picked === null && ready && !state.questions.some((question) => question.asked)) {
        return {
          command: { type: "intro" },
          label: "操作説明を映す",
          sub: "スクリーンと参加者のスマホに遊び方が出ます",
        };
      }
      return ready ?? lastAction(state);
    case "ranking":
      return ready;
  }
}

/**
 * 締め切り後・正解を出す前に、一覧で「次に出す」を選んだときの2つ目のボタン。選んでいなければ`null`。
 * 大きなボタンは正解発表のままにする（出題中に次の問題を選んでおいても、発表を飛ばさないように）
 */
export function skipAction(state: AdminState, picked: number | null): MainAction | null {
  if (!state.configured || picked === null) return null;
  const closed = state.phase === "closed";
  if (!closed && !awaitingHighlight(state)) return null;
  return {
    command: { type: "ready", number: picked },
    label: `${closed ? "発表せずに" : "正解を出さずに"}第${picked}問を出す（問題だけ）`,
    sub: "",
  };
}

// ---- 次の画面 ----

/** 「次の画面」に出すもの。`screen`が無ければ、`note`の文だけを出す */
export type NextScreen = { screen: ScreenState } | { note: string };

/** 大きなボタンを押した後に、スクリーンに映る画面。`planned`はモーダルで選んだ映すもの */
export function nextScreen(
  state: AdminState,
  picked: number | null,
  planned: ScreenChoice | null = null,
): NextScreen {
  const base: ScreenState = {
    role: "screen",
    phase: "idle",
    configured: state.configured,
    title: state.title,
    mode: state.mode,
    teamJoin: state.teamJoin,
    screenQr: state.screenQr,
    theme: state.theme,
    participantCount: state.participantCount,
    sharedAnswer: state.sharedAnswer,
    showAnswerTime: state.showAnswerTime,
    answerTargets: state.answerTargets,
    question: null,
    reveal: null,
    ranking: null,
    tiebreak: null,
    intro: null,
    teams: state.teams,
    teamCounts: [],
    answeredCount: 0,
  };
  const action = plannedAction(state, planned) ?? mainAction(state, picked);
  if (!action) return { note: "次の画面はありません" };
  switch (action.command.type) {
    case "intro":
      return {
        screen: {
          ...base,
          // 文面の出し分けのうち、押し直しの可否は司会の状態に無いので既定で出す
          intro: {
            allowChange: false,
            scoring: state.mode === "team" ? (state.sharedAnswer ? "shared" : "average") : "individual",
            next: nextNumber(state),
          },
        },
      };
    case "ready": {
      const question = state.questions[(picked ?? nextNumber(state))! - 1]!;
      const standby: StandbyView = {
        number: question.number,
        total: state.questions.length,
        text: question.text,
        choices: question.choices,
        ...(question.images ? { images: question.images } : {}),
        points: question.points,
        seconds: question.seconds,
        ...(question.pick ? { pick: question.pick } : {}),
      };
      return { screen: { ...base, standby } };
    }
    case "start": {
      const standby = state.standby!;
      return {
        screen: {
          ...base,
          phase: "question",
          question: {
            ...standby,
            hasNote: Boolean(state.questions[standby.number - 1]?.note),
            round: 0,
            allowChange: false,
            remainingMs: standby.seconds * 1000,
            graceRemainingMs: 0,
          },
        },
      };
    }
    case "close":
    case "reveal":
    case "highlight": {
      const { question, current } = state;
      if (!question || !current) {
        return { note: action.command.type === "close" ? "締め切り" : "同点決勝の結果" };
      }
      const closing = action.command.type === "close";
      const order = question.pick?.kind === "order";
      const shown = !order
        ? undefined
        : action.command.type === "reveal"
          ? 0
          : nextOrderShown(state.reveal?.shown ?? 0, question.choices.length);
      const held = order ? shown! < question.choices.length : action.command.type === "reveal" && state.revealHighlight === "manual";
      return {
        screen: {
          ...base,
          phase: closing ? "closed" : "reveal",
          question: { ...question, remainingMs: 0, graceRemainingMs: 0 },
          answeredCount: state.answeredCount,
          reveal: closing
            ? null
            : {
                answer: current.answer,
                note: state.questions[question.number - 1]?.note ?? null,
                counts: current.counts,
                ...(current.exact !== undefined ? { exact: current.exact } : {}),
                ...(current.combos ? { combos: current.combos } : {}),
                ...(shown !== undefined ? { shown } : {}),
                highlightInMs: held ? null : 0,
              },
        },
      };
    }
    case "ranking":
      return { screen: { ...base, phase: "ranking", ranking: state.ranking } };
    case "idle":
      return { screen: base };
    case "resume":
      return { note: "直前の画面に戻ります" };
    default:
      return { note: "次の画面はありません" };
  }
}

// ---- 足切り ----

/** 足切りのカードの入力。この司会画面の中だけで持つ */
export interface CutForm {
  /** どの区切りの入力か。区切りが変わったら作り直す */
  key: string;
  /** 条件を決めるカードを開いているか */
  open: boolean;
  rule: CutRule;
  /** 種類を切り替えて戻ったときに、決めかけた値を残す */
  points: number;
  percent: number;
}

const DEFAULT_PERCENT = 30;

/**
 * 今の状態に合わせた足切りの入力。足切りできる正解発表の間だけ返す。
 * 設定で区切った問題では最初から開き、条件には設定の値を入れておく
 */
export function cutFormFor(state: AdminState, form: CutForm | null): CutForm | null {
  const candidate = state.cutting;
  if (!candidate || state.phase !== "reveal") return null;
  const key = `${candidate.section}:${candidate.to}`;
  if (form?.key === key) return form;
  const { planned } = candidate;
  const points = planned?.type === "points" ? planned.value : Math.ceil(candidate.max / 2);
  const percent = planned?.type === "percent" ? planned.value : DEFAULT_PERCENT;
  return {
    key,
    open: planned !== null,
    rule: planned?.type === "percent" ? { type: "percent", value: percent } : { type: "points", value: points },
    points,
    percent,
  };
}

export function withCutType(form: CutForm, type: CutRule["type"]): CutForm {
  return { ...form, rule: { type, value: type === "points" ? form.points : form.percent } };
}

/** ＋−で条件を動かす。点数は1点ずつ、割合は5%ずつ */
export function stepCut(form: CutForm, candidate: CutCandidate, step: -1 | 1): CutForm {
  if (form.rule.type === "points") {
    const points = Math.min(candidate.max, Math.max(0, form.points + step));
    return { ...form, points, rule: { type: "points", value: points } };
  }
  const percent = Math.min(95, Math.max(5, form.percent + step * 5));
  return { ...form, percent, rule: { type: "percent", value: percent } };
}

/** 得点ごとの人数。点の高い順 */
export function scoreDistribution(scores: readonly number[]): { score: number; count: number }[] {
  const counts = new Map<number, number>();
  for (const score of scores) counts.set(score, (counts.get(score) ?? 0) + 1);
  return [...counts].map(([score, count]) => ({ score, count })).sort((a, b) => b.score - a.score);
}

/** 足切りのカードを開いている間の、大きなボタン。勝ち残る人がいない条件では押せない */
export function cutAction(candidate: CutCandidate, form: CutForm) {
  const { survivors, eliminated } = cutCounts(candidate.scores, form.rule);
  return {
    command: { type: "cut", after: candidate.to, rule: form.rule } as AdminCommand,
    label: "✂ 脱落を発表",
    sub:
      survivors === 0
        ? "勝ち残る人がいません。条件を変えてください"
        : form.rule.type === "points"
          ? `${form.rule.value}点以上の${survivors}人が通過します`
          : `下位の${eliminated}人が脱落します`,
    disabled: survivors === 0,
  };
}

/** 通過の条件の文。スクリーン・参加者画面と同じ言い方にする */
export const cutRuleText = (cut: Pick<CutView, "minScore">) => `${cut.minScore}点以上で通過`;

/**
 * 締め切り後のボタン。押すとまず選択肢ごとの人数が出るので、その名前にする
 * （同点決勝は数値の予想で、人数の画面が無い）
 */
function revealAction(state: AdminState): MainAction {
  const command: AdminCommand = { type: "reveal" };
  const manual = state.revealHighlight === "manual";
  if (state.tiebreak) {
    return {
      command,
      label: "正解発表",
      sub: manual ? "結果の画面に進みます（正解はまだ出ません）" : "スクリーンと参加者に正解が出ます",
    };
  }
  if (state.question?.pick?.kind === "order") {
    return {
      command,
      label: "回答人数を確認",
      sub: "スクリーンに並びごとの人数が出ます（正解は次から1つずつ出します）",
    };
  }
  return {
    command,
    label: "回答人数を確認",
    sub: manual
      ? "スクリーンに人数が出ます（正解はまだ出ません）"
      : "スクリーンに人数が出て、続けて正解が光ります",
  };
}

function lastAction(state: AdminState): MainAction {
  return {
    command: { type: "ranking" },
    label: "最終ランキングを出す",
    sub:
      state.ties.length > 0 && nextTiebreak(state)
        ? "同点決勝が必要な順位が残っています"
        : "全問を出題しました",
  };
}

/** 正解発表中で、司会の操作で正解を強調するのを待っている（設定の`revealHighlight`が`manual`） */
export function awaitingHighlight(state: AdminState): boolean {
  if (state.phase !== "reveal") return false;
  const ms = state.tiebreak ? state.tiebreak.result?.highlightInMs : state.reveal?.highlightInMs;
  return ms === null;
}

/** まだ出していない数値予想問題（番号の決め方はサーバーの`openTiebreak`と同じ） */
export function nextTiebreak(state: AdminState): AdminTiebreakQuestion | null {
  const asked = state.tiebreakQuestions.filter((q) => q.asked).map((q) => q.number);
  return state.tiebreakQuestions[Math.max(0, ...asked)] ?? null;
}

export interface TiePanel {
  /** 全問の発表が済み、今が同点決勝を出す時 */
  urgent: boolean;
  title: string;
  note: string;
}

/** 同点決勝の案内。出すものが無ければ`null` */
export function tiePanel(state: AdminState): TiePanel | null {
  // 出題中の同点決勝は、今の問題の欄に出す
  if (state.tiebreak && state.phase !== "reveal") return null;
  const asked = state.tiebreakQuestions.some((question) => question.asked);
  if (state.ties.length === 0) {
    return asked ? { urgent: false, title: "同点はありません", note: "" } : null;
  }
  const urgent = state.ranking.final;
  return {
    urgent,
    // チーム戦はチームの同点だけを分ける（個人の順位の同点は分けない）
    title: `${urgent ? "同点決勝が必要です" : "いまの同点"}${state.mode === "team" ? "（チーム）" : ""}`,
    note:
      state.tiebreakQuestions.length === 0
        ? "設定に数値予想問題（tiebreakQuestions）がありません。同じ順位のままになります。"
        : awaitingReveal(state)
          ? "締め切った問題の正解を発表すると、出題できます。"
          : urgent
          ? ""
          : "同点決勝は、ふつう全問の正解発表の後に出します。",
  };
}

/** 締め切った通常の問題が、正解発表を待っている */
const awaitingReveal = (state: AdminState) => state.phase === "closed" && state.question !== null;

/** その状態で使える操作か（サーバーが断る操作は押せないようにする） */
export function isAvailable(type: AdminCommand["type"], state: AdminState): boolean {
  switch (type) {
    case "open":
    case "ready":
      return state.configured && state.phase !== "question";
    case "start":
      return !!state.standby;
    case "openTiebreak":
      return state.configured && state.phase !== "question" && !awaitingReveal(state);
    case "close":
      return state.phase === "question";
    case "reveal":
      return state.phase === "closed";
    case "highlight":
      return awaitingHighlight(state);
    case "ranking":
      return state.configured && state.phase !== "question" && state.phase !== "ranking";
    case "idle":
      return state.phase !== "idle" || state.intro !== null || !!state.standby;
    case "intro":
      return state.configured && state.phase !== "question" && state.intro === null;
    case "resume":
      return state.resumable && (state.phase === "ranking" || state.phase === "idle");
    case "cut":
      return !!state.cutting;
    case "uncut":
    case "showCut":
      return !!state.lastCut && state.phase !== "question";
    case "theme":
      return true;
    case "resetAnswers":
    case "resetAll":
      return true;
  }
}

/** スクリーンの表示の4択。出題・締め切り・正解発表は「進行中」、操作説明は待機中の「説明」 */
export type ScreenChoice = "resume" | "intro" | "ranking" | "idle";

/** スクリーンの表示の4択で、今選ばれているもの。どれでもなければ`null` */
export function screenChoice(state: AdminState): ScreenChoice | null {
  if (state.intro) return "intro";
  // 先出し中も進行中のうち。ただし直前の締め切り・正解発表へ戻せるときは、選択済みにすると押せなくなる
  if (state.standby) return state.resumable ? null : "resume";
  if (state.phase === "ranking" || state.phase === "idle") return state.phase;
  return "resume";
}

/**
 * モーダルで映すものを選んだ後の、覚えておく値。「進行中」は直前の画面へ戻せるときだけ操作になり、
 * それ以外は選ぶのをやめて普段の進行に戻る（`null`）。今は使えない操作も`null`
 */
export function keptChoice(state: AdminState, choice: ScreenChoice | null): ScreenChoice | null {
  return choice !== null && isAvailable(choice, state) ? choice : null;
}

/** モーダルで映すものを選んでいる間の、大きなボタン。選んでいなければ`null` */
export function plannedAction(state: AdminState, planned: ScreenChoice | null): MainAction | null {
  const choice = keptChoice(state, planned);
  if (choice === null) return null;
  const stopping = choice === "idle" && state.phase === "question";
  const [label, sub] = {
    resume: ["進行中の画面に戻す", "直前の画面に戻ります"],
    intro: ["説明を映す", "スクリーンと参加者のスマホに遊び方が出ます"],
    ranking: ["ランキングを映す", "押すとスクリーンが切り替わります"],
    idle: [stopping ? "出題を中止して待機にする" : "待機画面にする", "押すとスクリーンが切り替わります"],
  }[choice] as [string, string];
  return { command: { type: choice }, label, sub };
}

export interface Confirmation {
  title: string;
  body: string;
  ok: string;
}

/** 押し間違えると困る操作の確認文。確認が要らなければ`null`。 */
export function confirmationFor(
  command: AdminCommand,
  state: AdminState,
  remainingMs: number,
): Confirmation | null {
  switch (command.type) {
    case "close":
      return remainingMs > 0
        ? {
            title: "制限時間の前に締め切る",
            body: `制限時間があと${Math.ceil(remainingMs / 1000)}秒残っています。`,
            ok: "締め切る",
          }
        : null;
    case "open":
    case "start": {
      const question = command.number === undefined ? null : state.questions[command.number - 1];
      if (!question?.asked) return null;
      return {
        title: `第${question.number}問を出し直す`,
        body: `この問題の回答 ${question.answeredCount}件を消して、もう一度出題します。${
          question.revealed && state.tiebreakQuestions.some((item) => item.revealed)
            ? "得点が変わるため、同点決勝の結果も取り消します。"
            : ""
        }`,
        ok: "出し直す",
      };
    }
    case "openTiebreak": {
      const question =
        command.number === undefined ? null : state.tiebreakQuestions[command.number - 1];
      if (!question?.asked) return null;
      return {
        title: `数値予想問題${question.number}を出し直す`,
        body: `この問題の予想と順位への反映を消して、もう一度出題します。${
          question.revealed &&
          state.tiebreakQuestions.some((item) => item.resultOrder > question.resultOrder)
            ? "この問題より後に反映した同点決勝の結果も取り消します。"
            : ""
        }`,
        ok: "出し直す",
      };
    }
    case "cut": {
      if (!state.cutting) return null;
      const { survivors, eliminated } = cutCounts(state.cutting.scores, command.rule);
      return {
        title: "脱落を発表する",
        body: `${eliminated}人が脱落し、${survivors}人が勝ち残ります。結果はすぐにスクリーンと参加者のスマホに出ます。`,
        ok: "発表する",
      };
    }
    case "uncut":
      return state.lastCut
        ? {
            title: "脱落を取り消す",
            body: `第${state.lastCut.section}セクションで脱落した${state.lastCut.eliminated}人が、また答えられるようになります。`,
            ok: "取り消す",
          }
        : null;
    case "idle":
      return state.phase === "question"
        ? { title: "出題を中止する", body: "出題中の問題を止めて、待機に戻します。", ok: "待機に戻す" }
        : null;
    case "resetAnswers":
      return {
        title: "回答のリセット",
        body: "全問の回答を消して待機に戻します。参加者は残ります。元に戻せません。",
        ok: "回答を消す",
      };
    case "resetAll":
      return {
        title: "全体のリセット",
        body: `参加者${state.participantCount}人と全問の回答を消します。参加者は登録し直しになります。元に戻せません。`,
        ok: "すべて消す",
      };
    default:
      return null;
  }
}

/** 状態を受け取ってから`elapsedMs`経った時点の、制限時間と猶予時間の残り */
export function remaining(
  question: Pick<QuestionView, "remainingMs" | "graceRemainingMs">,
  elapsedMs: number,
) {
  const over = Math.max(0, elapsedMs - question.remainingMs);
  return {
    limitMs: Math.max(0, question.remainingMs - elapsedMs),
    graceMs: Math.max(0, question.graceRemainingMs - over),
  };
}

export type AdminView = "live" | "players" | "settings" | "results";

/** URLの`#`が表す画面。画面名でないもの（`#questions-card`など）は進行 */
export function viewOf(hash: string): AdminView {
  const view = hash.slice(1);
  return view === "players" || view === "settings" || view === "results" ? view : "live";
}

/** 進行以外の画面に出す帯の文。操作を待っていなければ`null` */
export function liveAlert(state: AdminState): string | null {
  if (state.standby) return `第${state.standby.number}問の問題だけを出しています（開始の前です）`;
  if (state.phase !== "question" && state.phase !== "closed") return null;
  const { question, tiebreak } = state;
  const name = tiebreak ? "同点決勝" : question ? `第${question.number}問` : "問題";
  if (state.phase === "closed") return `${name}を締め切りました（正解発表の前です）`;
  const total =
    tiebreak?.groups.reduce((sum, group) => sum + group.count, 0) ?? state.answerTargets;
  return `${name}を出題中（回答 ${state.answeredCount} / ${total}）`;
}

/** 別の端末で司会画面を開くURL。大会IDが入力済みになる。キーは含めない */
export function adminPageUrl(origin: string, eventId: string): string {
  return `${origin}/admin/?event=${eventId}`;
}

const KEY = "quiz-live:admin-key";
const RECENT = "quiz-live:admin-events";
/** 最後に開いていた大会。ホーム画面のアイコンは大会IDの無い`/admin/`で開くので、ここから戻す */
const LAST = "quiz-live:admin-last-event";
const MAX_RECENT = 5;
const accessKeyName = (eventId: string) => `quiz-live:access-key:${eventId}`;

/** 管理キー・大会ごとのアクセスキーと、最近使った大会ID。保存できない端末ではこのページの間だけ覚える。 */
export function adminStore(storage: KeyValueStore | null) {
  const memory = new Map<string, string>();
  const read = (key: string): string | null => {
    try {
      return storage?.getItem(key) ?? memory.get(key) ?? null;
    } catch {
      return memory.get(key) ?? null;
    }
  };
  const write = (key: string, value: string | null) => {
    if (value === null) memory.delete(key);
    else memory.set(key, value);
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, value);
    } catch {
      // メモリには残っている
    }
  };
  const recent = (): string[] => {
    try {
      const value: unknown = JSON.parse(read(RECENT) ?? "[]");
      return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
    } catch {
      return [];
    }
  };

  const key = () => read(KEY);

  return {
    /** 管理キー */
    key,
    saveKey: (value: string) => write(KEY, value),
    clearKey: () => write(KEY, null),
    /** その大会を開くのに使うキー。アクセスキーが無ければ管理キー */
    keyFor: (eventId: string) => read(accessKeyName(eventId)) ?? key(),
    /** 開けたキーを覚える。管理キーと同じなら、大会ごとには持たない */
    saveKeyFor: (eventId: string, value: string) =>
      write(accessKeyName(eventId), value === key() ? null : value),
    /** `keyFor`のキーが通らなかったときに、そのキーだけを消す */
    rejectKeyFor(eventId: string) {
      write(read(accessKeyName(eventId)) === null ? KEY : accessKeyName(eventId), null);
      if (read(LAST) === eventId) write(LAST, null);
    },
    recent,
    /** 大会IDの無いURLで開いたときに戻る大会。キーが残っていなければ戻らない */
    lastOpened(): string | null {
      const eventId = read(LAST);
      return eventId !== null && (read(accessKeyName(eventId)) ?? key()) !== null ? eventId : null;
    },
    setLastOpened: (eventId: string) => write(LAST, eventId),
    /** 大会を切り替える・開けなかったときに忘れる */
    clearLastOpened: () => write(LAST, null),
    remember(eventId: string) {
      const list = [eventId, ...recent().filter((item) => item !== eventId)];
      // 一覧から外れた大会のキーは、消す手段が無くなるので残さない
      for (const id of list.slice(MAX_RECENT)) write(accessKeyName(id), null);
      write(RECENT, JSON.stringify(list.slice(0, MAX_RECENT)));
    },
  };
}

/**
 * 作った直後の小窓に出している内容。小窓の間に再読み込みしても出し直せるように、
 * そのタブの`sessionStorage`に置き、司会用画面へ進んだら消す
 */
export function createdStore(storage: KeyValueStore | null) {
  const KEY = "quiz-live:created";
  return {
    save(eventId: string, accessKey: string) {
      try {
        storage?.setItem(KEY, JSON.stringify({ eventId, accessKey }));
      } catch {
        // 保存できない端末では、出し直さない
      }
    },
    read(): { eventId: string; accessKey: string } | null {
      try {
        const value = JSON.parse(storage?.getItem(KEY) ?? "null") as Record<string, unknown> | null;
        const { eventId, accessKey } = value ?? {};
        return typeof eventId === "string" && typeof accessKey === "string" ? { eventId, accessKey } : null;
      } catch {
        return null;
      }
    },
    clear() {
      try {
        storage?.removeItem(KEY);
      } catch {
        // 読めない端末には残っていない
      }
    },
  };
}

export { textColorOn } from "../common/color.js";

export interface PosterPage {
  /** 帯の大きな文字（チーム名か大会名） */
  heading: string;
  /** 帯の小さな文字 */
  kicker: string;
  color: string;
  url: string;
  /** 共通のQRコードで、読み取った後にチームを選ぶ */
  chooseTeam: boolean;
}

/** QRポスターの中身。チーム戦はチームごとに1枚、個人戦と共通のQRコードでチームを選ぶチーム戦は1枚。 */
export function posterPages(state: AdminState, origin: string, eventId: string): PosterPage[] {
  if (!state.configured) return [];
  const url = `${origin}/e/${eventId}`;
  if (state.mode !== "team" || state.teamJoin === "select") {
    return [
      { heading: state.title, kicker: "全員参加クイズ", color: "#1c2447", url, chooseTeam: state.mode === "team" },
    ];
  }
  return state.teams.map((team) => ({
    heading: team.name,
    kicker: state.title,
    color: team.color,
    url: `${url}/t/${team.code}`,
    chooseTeam: false,
  }));
}
