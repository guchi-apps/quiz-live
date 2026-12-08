/**
 * 参加者画面の描画。要素は `public/player/index.html` にある。
 * ニックネームなど利用者の入力を出すため、`innerHTML` は使わない。
 */
import type { AnswerInput, PlayerState, QuestionView } from "../../shared/protocol.js";
import { choiceSymbols } from "../common/choices.js";
import {
  answerView,
  screenOf,
  verdict,
  type AnswerView,
  type Receipt,
  type ScreenInput,
} from "./model.js";

export const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

export interface Model extends Omit<ScreenInput, "hasIdentity"> {
  recoveryCode: string | null;
  connected: boolean;
  pending: AnswerInput | null;
  receipt: Receipt | null;
  remainingMs: number;
}

function node(tag: string, className = "", ...children: (Node | string)[]): HTMLElement {
  const created = document.createElement(tag);
  created.className = className;
  created.append(...children);
  return created;
}

function setTeam(target: HTMLElement, team: { name: string; color: string } | undefined) {
  target.hidden = !team;
  target.textContent = team?.name ?? "";
  target.style.borderColor = team?.color ?? "";
}

/** 残り時間の表示だけを更新する。ボタンを作り直さないように`render`と分けている */
export function renderTimer(question: QuestionView, remainingMs: number) {
  const ratio = Math.min(1, remainingMs / (question.seconds * 1000));
  element("bar").style.transform = `scaleX(${ratio})`;
  element("seconds").textContent = `残り ${Math.ceil(remainingMs / 1000)} 秒`;
}

const STATUS_TEXT = {
  sending: "送信待ち… このままお待ちください",
  sent: "送信済み ✓",
};

function answerStatusText(view: AnswerView, closed: boolean): string {
  if (view.delivery === "late") {
    return view.choice === null ? "締め切りに間に合いませんでした" : "変更は間に合いませんでした";
  }
  if (view.delivery !== "none") return STATUS_TEXT[view.delivery];
  return closed ? "未回答" : "答えを1つ選んでください";
}

function renderQuestion(
  state: PlayerState,
  question: QuestionView,
  model: Model,
  choose: (choice: number) => void,
) {
  const closed = state.phase !== "question" || model.remainingMs <= 0;
  const view = answerView(state, model.pending, model.receipt, model.remainingMs);
  const { symbols, marksOnly } = choiceSymbols(question.choices);

  element("number").textContent = `第${question.number}問／全${question.total}問`;
  const points = element("points");
  points.hidden = question.points === 1;
  points.textContent = `${question.points}点問題`;
  element("closed").hidden = !closed;
  element("timer").hidden = closed;
  if (!closed) renderTimer(question, model.remainingMs);
  element("text").textContent = question.text;

  const answers = element("answers");
  // 出題が変わったときだけ作り直す（押している最中のボタンを消さない）
  const key = JSON.stringify([question.round, question.choices]);
  if (answers.dataset.key !== key) {
    answers.dataset.key = key;
    answers.classList.toggle("marks", marksOnly);
    answers.replaceChildren(
      ...question.choices.map((choice, index) => {
        const button = node(
          "button",
          `choice c${index + 1}`,
          node("span", "symbol", symbols[index]!),
          node("span", "label", marksOnly ? "" : choice),
          node("span", "mine", "✓ あなたの回答"),
        ) as HTMLButtonElement;
        button.type = "button";
        return button;
      }),
    );
  }
  answers.querySelectorAll("button").forEach((button, index) => {
    const selected = view.choice === index + 1;
    button.classList.toggle("selected", selected);
    button.classList.toggle("dim", !selected && !view.canAnswer);
    button.setAttribute("aria-pressed", String(selected));
    button.disabled = !view.canAnswer;
    button.onclick = () => {
      if (!selected) choose(index + 1);
    };
  });

  const status = element("answer-status");
  status.className = view.delivery;
  status.textContent = answerStatusText(view, closed);
}

const VERDICTS = { correct: "⭕ 正解", wrong: "❌ 不正解", unanswered: "未回答" };

function renderReveal(state: PlayerState, question: QuestionView) {
  const { answer, counts, note } = state.reveal!;
  const mine = state.me?.answer ?? null;
  const result = verdict(answer, mine);
  const { symbols, marksOnly } = choiceSymbols(question.choices);
  const label = (index: number) => (marksOnly ? "" : question.choices[index]!);

  const heading = element("verdict");
  heading.className = result;
  heading.textContent = VERDICTS[result];
  element("correct").textContent =
    `第${question.number}問　正解は ${symbols[answer - 1]} ${label(answer - 1)}`;

  const total = Math.max(1, counts.reduce((sum, count) => sum + count, 0));
  element("counts").replaceChildren(
    ...counts.map((count, index) => {
      const bar = node("i");
      bar.style.width = `${(count / total) * 100}%`;
      const right = index + 1 === answer;
      return node(
        "li",
        right ? "right" : "",
        node(
          "div",
          "head",
          node("em", `c${index + 1}`, symbols[index]!),
          node(
            "span",
            "label",
            `${label(index)}${right ? " ⭕" : ""}${mine === index + 1 ? "（あなた）" : ""}`,
          ),
          node("b", "", `${count}人`),
        ),
        node("div", "meter", bar),
      );
    }),
  );

  const explanation = element("note");
  explanation.hidden = !note;
  explanation.textContent = note ? `解説：${note}` : "";
}

/** 点数が正解数と違う（2点問題がある）ときは、順位の根拠の点数も出す */
const scoreText = ({ correct, score }: { correct: number; score: number }) =>
  score === correct ? `${correct}問` : `${correct}問・${score}点`;

function rankingRow(rank: number, name: string, value: string, mine: boolean) {
  return node(
    "li",
    mine ? "me" : "",
    node("b", "", String(rank)),
    node("span", "label", mine ? `${name}（あなた）` : name),
    node("span", "value", value),
  );
}

function renderRanking(state: PlayerState) {
  const me = state.me!;
  const { standing } = me;
  const entries = state.ranking?.entries ?? [];
  const team = state.ranking?.teams?.find((entry) => entry.name === me.team?.name);

  element("ranking-title").textContent = state.ranking?.final ? "最終結果" : "途中経過";
  element("ranking-empty").hidden = entries.length > 0 || standing !== null;
  element("standing").hidden = standing === null;
  if (standing) {
    element("standing-total").textContent = `あなたの順位（${standing.total}人中）`;
    element("standing-rank").textContent = `${standing.rank}位`;
    element("standing-score").textContent = `正解 ${scoreText(standing)}`;
  }
  element("team-standing").hidden = !team;
  if (team) {
    element("team-name").textContent = `${team.name}の順位`;
    element("team-rank").textContent = `${team.rank}位`;
  }

  const isMe = (entry: { rank: number; nickname: string }) =>
    entry.rank === standing?.rank && entry.nickname === me.nickname;
  const rows = entries.map((entry) =>
    rankingRow(entry.rank, entry.nickname, scoreText(entry), isMe(entry)),
  );
  // 上位に入っていなければ、自分の行を最後に足す
  if (standing && !entries.some(isMe)) {
    rows.push(rankingRow(standing.rank, me.nickname, scoreText(standing), true));
  }
  element("top").replaceChildren(...rows);
}

export function render(model: Model, choose: (choice: number) => void) {
  const { state, recoveryCode } = model;
  const hasIdentity = recoveryCode !== null;
  const screen = screenOf({ ...model, hasIdentity });
  const me = hasIdentity ? (state?.me ?? null) : null;

  // 大会が無ければつなぎ直さないので、接続の表示は出さない
  element("connection").hidden = model.missing === true;
  element("connection").classList.toggle("offline", !model.connected);
  element("connection-text").textContent = model.connected ? "つながっています" : "再接続中…";
  element("who").hidden = !hasIdentity || state?.ended === true || model.missing === true;
  element("my-name").textContent = me?.nickname ?? "";

  for (const view of document.querySelectorAll<HTMLElement>("[data-screen]")) {
    view.hidden = view.dataset.screen !== screen.name;
  }
  element("message").textContent = screen.message;
  element("title").textContent = state?.configured ? state.title : "クイズに参加";

  const joining = screen.name === "register" || screen.name === "recover";
  element("title").hidden = !joining && screen.name !== "message";
  const toggle = element("switch");
  // チームのURLに誤りがあっても、復帰コードでは戻れる
  const blocked = screen.name === "message" && !hasIdentity && !!state?.configured;
  toggle.hidden = !joining && !blocked;
  toggle.textContent = model.recovering ? "はじめて参加する" : "復帰コードで続きから参加する";
  element("error").hidden = !joining;

  setTeam(element("join-team"), state?.teams.find((team) => team.code === model.teamCode));
  element("code").textContent = recoveryCode ?? "";
  element("code-name").textContent = me ? `ニックネーム「${me.nickname}」と一緒に使います。` : "";

  if (!state) return;
  if (screen.name === "idle") {
    setTeam(element("team"), me?.team ?? undefined);
    element("count").textContent = String(state.participantCount);
  } else if (screen.name === "question") {
    renderQuestion(state, state.question!, model, choose);
  } else if (screen.name === "reveal") {
    renderReveal(state, state.question!);
  } else if (screen.name === "ranking") {
    renderRanking(state);
  }
}
