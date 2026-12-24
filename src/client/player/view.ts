/**
 * 参加者画面の描画。要素は `public/player/index.html` にある。
 * ニックネームなど利用者の入力を出すため、`innerHTML` は使わない。
 */
import type {
  AnswerInput,
  PlayerSelf,
  PlayerState,
  QuestionView,
  TiebreakView,
} from "../../shared/protocol.js";
import type { Team } from "../../shared/config.js";
import { choiceSymbols, pickGuide } from "../common/choices.js";
import { introText } from "../common/intro.js";
import { picture } from "../common/picture.js";
import { formatSeconds, formatTotalSeconds, TIMER_LOW_SECONDS } from "../common/seconds.js";
import { textColorOn } from "../common/color.js";
import { decodePicks, formatCode } from "../../shared/picks.js";
import {
  answerMark,
  answerView,
  guessView,
  orderRevealing,
  parseGuess,
  picksOf,
  pickView,
  screenOf,
  verdict,
  watchingReveal,
  type AnswerMark,
  type AnswerView,
  type Receipt,
  type ScreenInput,
  cutScoreLabel,
} from "./model.js";
import type { ConnectionStatus } from "../common/connection.js";

export const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

export interface Model extends Omit<ScreenInput, "hasIdentity"> {
  recoveryCode: string | null;
  connection: ConnectionStatus;
  pending: AnswerInput | null;
  receipt: Receipt | null;
  remainingMs: number;
  /** 画像IDから表示するURLを作る */
  imageUrl: (imageId: string) => string;
  /** 複数選択・順番選択で、今選んでいる番号（まだ送っていない分を含む） */
  draft: number[];
  /** 今の出題で、`draft`を自分で操作して、まだ送っていない */
  draftEdited: boolean;
  /** 今の同点決勝で、予想の入力欄を自分で書き換えて、まだ送っていない */
  guessEdited: boolean;
}

/** 画面の操作 */
export interface Actions {
  /** 1択の問題の選択肢を押した（すぐ送る） */
  choose: (choice: number) => void;
  /** 複数選択・順番選択の選択肢を押した */
  toggle: (choice: number) => void;
  /** 順番選択の「リセット」 */
  reset: () => void;
  /** 複数選択・順番選択の「回答を送信する」 */
  submit: () => void;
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

/**
 * 共通のQRコードで開いたときのチームの選択。選んだチームは入力欄（`name="team"`）が持つ。
 * 状態は何度も届くので、チームが変わったときだけ作り直す（選んだものを消さないように）
 */
function renderTeamChoice(teams: Team[]) {
  const box = element("team-choice");
  box.hidden = teams.length === 0;
  const options = element("team-options");
  const key = JSON.stringify(teams);
  if (options.dataset.key === key) return;
  const chosen = options.querySelector<HTMLInputElement>("input:checked")?.value;
  options.dataset.key = key;
  options.replaceChildren(
    ...teams.map((team) => {
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "team";
      radio.value = team.code;
      radio.required = true;
      radio.checked = team.code === chosen;
      const label = node("label", "", radio, team.name);
      label.style.borderColor = team.color;
      label.style.setProperty("--team", team.color);
      label.style.setProperty("--team-text", textColorOn(team.color));
      return label;
    }),
  );
}

/** 残り時間の表示だけを更新する。ボタンを作り直さないように`render`と分けている */
export function renderTimer(asking: QuestionView | TiebreakView, remainingMs: number) {
  const ratio = Math.min(1, remainingMs / (asking.seconds * 1000));
  // 通常の問題と同点決勝で、置き場所だけが違う
  const prefix = "groups" in asking ? "tb-" : "";
  element(`${prefix}bar`).style.transform = `scaleX(${ratio})`;
  const seconds = Math.min(asking.seconds, Math.ceil(remainingMs / 1000));
  element(`${prefix}seconds`).querySelector("b")!.textContent = String(seconds);
  element(`${prefix}timer`).classList.toggle("low", seconds <= TIMER_LOW_SECONDS);
}

const STATUS_TEXT = {
  sending: "送信待ち… このままお待ちください",
  sent: "送信済み ✓",
};

/** 送れていない間だけ、画面全体を枠で囲む（#292） */
function setFrame(mark: AnswerMark) {
  element("unsent-frame").hidden = mark === null || mark === "sent";
}

function answerStatusText(
  view: AnswerView,
  closed: boolean,
  team: PlayerSelf["teamAnswer"],
  symbols: string[],
  question: QuestionView,
): string {
  if (view.delivery === "late") {
    return view.choice === null ? "時間内に届きませんでした" : "変更は間に合いませんでした";
  }
  // 1チーム1回答。チームの誰かが答えていれば、その回答と押した人を出す
  if (view.delivery === "sent" && team) {
    return team.mine
      ? "送信済み ✓（チームの回答）"
      : `チームの回答：${formatCode(question.pick?.kind ?? "single", team.choice, symbols)}（${team.nickname}さん）`;
  }
  if (view.delivery !== "none") return STATUS_TEXT[view.delivery];
  // 複数選択・順番選択は、何をするかを問題文の下の案内に出している
  return closed ? "未回答" : question.pick ? "" : "答えを1つ選んでください";
}

function renderQuestion(state: PlayerState, question: QuestionView, model: Model, actions: Actions) {
  const closed = state.phase !== "question" || model.remainingMs <= 0;
  const view = answerView(state, model.pending, model.receipt, model.remainingMs);
  const { symbols, marksOnly } = choiceSymbols(question.choices, question.images);

  const watching = state.me?.eliminated === true;
  element("watching").hidden = !watching;
  const points = element("points");
  points.hidden = question.points === 1;
  points.textContent = `${question.points}点問題`;
  // 締め切った後は、時間が0の表示を残す（司会が早く締め切った場合も0にする）
  renderTimer(question, closed ? 0 : model.remainingMs);
  element("text").textContent = question.text;

  const answers = element("answers");
  // 出題が変わったときだけ作り直す（押している最中のボタンを消さない）
  const key = JSON.stringify([question.round, question.choices, question.images]);
  if (answers.dataset.key !== key) {
    answers.dataset.key = key;
    answers.classList.toggle("marks", marksOnly);
    answers.classList.toggle("pictures", !!question.images);
    answers.replaceChildren(
      ...question.choices.map((choice, index) => {
        const image = question.images?.[index];
        const parts = [
          node("span", "symbol", symbols[index]!),
          node("span", "label", marksOnly ? "" : choice),
        ];
        const button = node(
          "button",
          `choice c${index + 1}`,
          // 画像のある問題は、上に画像、下に記号と文字。画像の無い選択肢は枠だけ空ける
          ...(question.images
            ? [
                image
                  ? picture(model.imageUrl(image), choice || `${symbols[index]}の画像`)
                  : node("span", "picture none"),
                node("span", "caption", ...parts),
              ]
            : parts),
          node("span", "mine", state.sharedAnswer ? "✓ チームの回答" : "✓ あなたの回答"),
        ) as HTMLButtonElement;
        button.type = "button";
        return button;
      }),
    );
    // 選択肢の欄がスクロールする画面（#281）では、前の問題の位置を引き継がない
    answers.scrollTop = 0;
  }
  const rule = question.pick;
  // 複数選択・順番選択は、押せる間は選んでいる途中の番号、押せなくなったら記録された回答を出す
  const picks = rule ? (view.canAnswer ? model.draft : picksOf(view.choice)) : [];
  answers.classList.toggle("picking", !!rule);
  // 数が決まった複数選択で選び終えたら、残りは押しても選べないので薄くする
  const full = rule?.kind === "multi" && rule.count !== null && picks.length >= rule.count;
  answers.querySelectorAll("button").forEach((button, index) => {
    const at = picks.indexOf(index + 1);
    const selected = rule ? at >= 0 : view.choice === index + 1;
    button.classList.toggle("selected", selected);
    button.classList.toggle("dim", !selected && (!view.canAnswer || full));
    button.setAttribute("aria-pressed", String(selected));
    button.disabled = !view.canAnswer;
    if (rule) {
      button.querySelector(".mine")!.textContent = rule.kind === "order" ? `${at + 1}番目` : "✓ 選択";
    }
    button.onclick = () => {
      if (rule) actions.toggle(index + 1);
      else if (!selected) actions.choose(index + 1);
    };
  });
  const changed =
    !!rule && model.draftEdited && pickView(rule, picks, question.choices.length).code !== view.choice;
  const mark = answerMark(state.phase, view, model.remainingMs, changed);
  setFrame(mark);
  renderPicking(question, view, picks, symbols, mark, actions);

  const status = element("answer-status");
  status.className = view.delivery;
  const team = state.me?.teamAnswer ?? null;
  let text = answerStatusText(view, closed, team, symbols, question);
  if (mark === "unsent" && !rule) text = "まだ回答していません。1つ押してください";
  else if (mark === "sent" && !team) text = "✓ 回答を送信しました";
  // 選び直した後は「送信済み」を出さない（送信のボタンの上に、未送信を出している）
  else if (mark === "changed") text = "";
  // 観戦中のことは、問題の上に出している
  status.textContent = watching ? "" : text;
  // 文言が無いとき（複数選択・順番選択の未送信）は、色の付いた空の枠を出さない
  status.dataset.mark = status.textContent ? (mark ?? "") : "";
}

/** 複数選択・順番選択の、答え方の案内・選んだ順・送信のボタン */
function renderPicking(
  question: QuestionView,
  view: AnswerView,
  picks: number[],
  symbols: string[],
  mark: AnswerMark,
  actions: Actions,
) {
  const rule = question.pick;
  const parts = ["pick-bar", "pick-actions", "pick-hint"].map((id) => element(id));
  for (const part of parts) part.hidden = !rule;
  element("pick-seq").hidden = rule?.kind !== "order";
  if (!rule) return;

  const count = question.choices.length;
  const { complete, remaining, code } = pickView(rule, picks, count);
  // 締め切った後・送り直せない回答の後・観戦中は、押す案内を出さない
  const { title, how } = pickGuide(rule);
  element("pick-title").textContent = title;
  const guide = element("pick-how");
  guide.hidden = !view.canAnswer;
  guide.textContent = how;
  element("pick-count").textContent =
    rule.kind === "order"
      ? `${picks.length} / ${count}`
      : rule.count === null
        ? `${picks.length}つ選択中`
        : `${picks.length} / ${rule.count}`;

  if (rule.kind === "order") {
    element("pick-seq").replaceChildren(
      ...question.choices.map((_, position) => {
        const pick = picks[position];
        return pick === undefined
          ? node("li", "", `${position + 1}番目`)
          : node("li", `filled c${pick}`, symbols[pick - 1]!);
      }),
    );
  }

  const actionsBox = element("pick-actions");
  actionsBox.hidden = !view.canAnswer;
  actionsBox.classList.toggle("solo", rule.kind !== "order");
  const reset = element<HTMLButtonElement>("pick-reset");
  reset.hidden = rule.kind !== "order";
  reset.disabled = picks.length === 0;
  reset.onclick = actions.reset;
  const unsent = mark === "unsent" || mark === "changed";
  const warning = element("pick-unsent");
  warning.hidden = !unsent;
  warning.textContent = `${mark === "changed" ? "変更は" : ""}まだ送信されていません${complete ? " ▼ 下を押してください" : ""}`;
  // 送った回答と同じ選び方なら、送り直さない
  const unchanged = view.delivery !== "none" && view.choice === code;
  const submit = element<HTMLButtonElement>("pick-submit");
  submit.disabled = !complete || unchanged;
  submit.classList.toggle("urge", unsent && !submit.disabled);
  submit.textContent = unchanged
    ? "送信済み"
    : complete
      ? view.delivery === "none"
        ? "回答を送信する"
        : "回答を送り直す"
      : remaining === null
        ? "1つ以上選んでください"
        : rule.kind === "order"
          ? `あと${remaining}つ`
          : `あと${remaining}つ選んでください`;
  submit.onclick = actions.submit;

  const hint = element("pick-hint");
  hint.hidden = !view.canAnswer;
  hint.textContent =
    rule.kind === "order"
      ? "もう一度押すと外せます（後の順番は繰り上がります）"
      : rule.count === null
        ? "もう一度押すと選択を外せます。いくつ選んでも送信できます"
        : remaining === 0
          ? "選び直すときは、選んだものを押して外してください"
          : `もう一度押すと選択を外せます。${rule.count}つ選ぶと送信できます`;
}

const VERDICTS = { correct: "正解", wrong: "不正解", unanswered: "未回答" };

// 正解・不正解の印は、端末ごとに見た目が変わる絵文字ではなくSVGで描く（#293）。色は文字の色を引き継ぐ
const VERDICT_MARKS = {
  correct: '<circle cx="44" cy="44" r="16" fill="none" stroke="#fff" stroke-width="7"/>',
  wrong: '<path d="M31 31L57 57M57 31L31 57" stroke="#fff" stroke-width="7" stroke-linecap="round"/>',
  unanswered: '<path d="M30 44H58" stroke="#fff" stroke-width="7" stroke-linecap="round"/>',
};

function verdictIcon(result: keyof typeof VERDICT_MARKS): HTMLElement {
  const icon = node("span", "icon");
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = `<svg viewBox="0 0 88 88"><circle cx="44" cy="44" r="44" fill="currentColor" opacity=".16"/><circle cx="44" cy="44" r="34" fill="currentColor"/>${VERDICT_MARKS[result]}</svg>`;
  return icon;
}

/** 正解発表の1行。枠は自分の回答、左上の丸は正解の選択肢（#293） */
function answerRow(state: PlayerState, right: boolean, mine: boolean, ...children: HTMLElement[]) {
  const row = node("li", [right ? "right" : "", mine ? "mine" : ""].join(" ").trim(), ...children);
  if (right) {
    const stamp = node("span", "stamp");
    stamp.setAttribute("role", "img");
    stamp.setAttribute("aria-label", "正解");
    row.prepend(stamp);
  }
  if (mine) row.append(node("span", "sr", state.sharedAnswer ? "チームの回答" : "あなたの回答"));
  return row;
}

/** 枠と丸の意味。順番を答える問題は行に印を付けないので出さない */
function renderLegend(state: PlayerState, shown: boolean, answered: boolean) {
  element("legend").hidden = !shown;
  element("legend-mine").hidden = !answered;
  element("legend-mine-label").textContent = state.sharedAnswer ? "チームの回答" : "あなたの回答";
}

function renderReveal(state: PlayerState, question: QuestionView, model: Model) {
  const { answer, counts, note } = state.reveal!;
  const mine = state.me?.answer ?? null;
  const result = verdict(answer, mine);
  const { symbols, marksOnly } = choiceSymbols(question.choices, question.images);
  const label = (index: number) => (marksOnly ? "" : question.choices[index]!);

  const heading = element("verdict");
  const watching = watchingReveal(state.me);
  const pending = orderRevealing(state);
  heading.className = watching ? "unanswered" : pending ? "pending" : result;
  if (watching) heading.textContent = "👀 観戦中";
  else if (pending) heading.textContent = "正解発表中…";
  else heading.replaceChildren(verdictIcon(result), VERDICTS[result]);
  renderLegend(state, question.pick?.kind !== "order", mine !== null);
  if (question.pick) {
    renderPickReveal(state, question, model, symbols, label, pending);
    return;
  }
  element("my-picks").hidden = true;
  element("exact").hidden = true;
  // 回答時間は設定でオンの大会だけ。未回答・1チーム1回答・古いサーバーでは出さない
  const time = state.showAnswerTime ? (state.me?.answerTime ?? null) : null;
  const answerTime = element("answer-time");
  answerTime.hidden = time === null || mine === null;
  answerTime.textContent = time === null ? "" : `${formatSeconds(time)}で回答`;
  element("correct").textContent =
    `第${question.number}問　正解は ${symbols[answer - 1]} ${label(answer - 1)}`;

  const total = Math.max(1, counts.reduce((sum, count) => sum + count, 0));
  const list = element("counts");
  // 同じ内容が何度も届くので、画像は変わったときだけ作る
  const thumbnails = new Map(
    Array.from(list.querySelectorAll<HTMLElement>(".picture[data-id]"), (box) => [box.dataset.id!, box]),
  );
  const thumbnail = (id: string, index: number) => {
    // 同じ画像を2つの選択肢に使う設定でも、枠は別にする
    const key = `${index}:${id}`;
    const box = thumbnails.get(key) ?? picture(model.imageUrl(id), `${symbols[index]}の画像`);
    box.dataset.id = key;
    return box;
  };
  list.replaceChildren(
    ...counts.map((count, index) => {
      const image = question.images?.[index];
      const bar = node("i");
      bar.style.width = `${(count / total) * 100}%`;
      const right = index + 1 === answer;
      return answerRow(
        state,
        right,
        mine === index + 1,
        node(
          "div",
          "head",
          node("em", `c${index + 1}`, symbols[index]!),
          ...(image ? [thumbnail(image, index)] : []),
          node("span", "label", label(index)),
          node("b", "", `${count}${state.sharedAnswer ? "チーム" : "人"}`),
        ),
        node("div", "meter", bar),
      );
    }),
  );

  const explanation = element("note");
  explanation.hidden = !note;
  explanation.textContent = note ? `解説：${note}` : "";
}

/**
 * 複数選択・順番選択の正解発表。複数選択は選択肢ごとの選んだ人数、順番選択は正しい順に並べて
 * 1番目からその位置まで順番通りに合っている人数を出す。順番選択の正解を司会が1つずつ出している間は、出した位置まで
 */
function renderPickReveal(
  state: PlayerState,
  question: QuestionView,
  model: Model,
  symbols: string[],
  label: (index: number) => string,
  pending: boolean,
) {
  const { answer, counts, note, exact } = state.reveal!;
  const kind = question.pick!.kind;
  const mine = state.me?.answer ?? null;
  const unit = state.sharedAnswer ? "チーム" : "人";
  const time = state.showAnswerTime ? (state.me?.answerTime ?? null) : null;
  const answerTime = element("answer-time");
  answerTime.hidden = pending || time === null || mine === null;
  answerTime.textContent = time === null ? "" : `${formatSeconds(time)}で回答`;
  element("correct").textContent = pending
    ? `第${question.number}問　スクリーンで1つずつ発表されます`
    : `第${question.number}問　正解は ${formatCode(kind, answer, symbols)}`;
  const myPicks = element("my-picks");
  myPicks.hidden = mine === null || watchingReveal(state.me);
  myPicks.textContent =
    mine === null ? "" : `${state.sharedAnswer ? "チームの回答" : "あなた"} ${formatCode(kind, mine, symbols)}`;

  const correct = decodePicks(answer);
  const chosen = picksOf(mine);
  const total = Math.max(1, ...counts);
  const row = (index: number | null, position: number | null) => {
    const right = index !== null && correct.includes(index + 1);
    const head = node("div", "head");
    if (position !== null) {
      head.append(node("span", index === null ? "pos unknown" : "pos", `${position + 1}番目`));
    }
    if (index === null) {
      head.append(node("span", "label", "？"));
      return node("li", "", head);
    }
    head.append(
      node("em", `c${index + 1}`, symbols[index]!),
      ...(question.images?.[index] ? [picture(model.imageUrl(question.images[index]!), `${symbols[index]}の画像`)] : []),
      node("span", "label", label(index)),
      node("b", "", `${counts[index] ?? 0}${unit}`),
    );
    const bar = node("i");
    bar.style.width = `${((counts[index] ?? 0) / total) * 100}%`;
    // 順番選択は並びそのものが正解なので、枠も丸も付けない
    const meter = node("div", "meter", bar);
    return kind === "multi"
      ? answerRow(state, right, chosen.includes(index + 1), head, meter)
      : node("li", "", head, meter);
  };
  element("counts").replaceChildren(
    ...(kind === "order"
      ? question.choices.map((_, position) => {
          const pick = correct[position];
          return row(pick === undefined ? null : pick - 1, position);
        })
      : question.choices.map((_, index) => row(index, null))),
  );

  const exactLine = element("exact");
  exactLine.hidden = pending || exact === undefined;
  exactLine.replaceChildren(
    `${kind === "order" ? "完全正解" : "全部正解"}`,
    node("b", "", String(exact ?? 0)),
    `${unit}`,
  );
  const explanation = element("note");
  explanation.hidden = pending || !note;
  explanation.textContent = note ? `解説：${note}` : "";
}

/** 点数が正解数と違う（2点問題がある）ときは、順位の根拠の点数も出す */
const scoreText = ({ correct, score }: { correct: number; score: number }) =>
  score === correct ? `${correct}問` : `${correct}問・${score}点`;

function rankingRow(rank: number, name: string, value: string, mine: boolean, suffix = "（あなた）") {
  return node(
    "li",
    mine ? "me" : "",
    node("b", "", `${rank}`),
    node("span", "label", mine ? `${name}${suffix}` : name),
    node("span", "value", value),
  );
}

/** 1チーム1回答の順位。個人の順位は無く、自分のチームの順位とチームの一覧を出す */
function renderTeamRanking(state: PlayerState) {
  const me = state.me!;
  const { standing } = me;
  const teams = state.ranking?.teams ?? [];
  element("ranking-title").textContent = state.ranking?.final ? "最終結果" : "途中経過";
  element("ranking-empty").hidden = teams.length > 0 || standing !== null;
  element("standing").hidden = standing === null;
  element("team-standing").hidden = true;
  element("standing-time").hidden = true;
  if (standing) {
    element("standing-total").textContent = `${me.team?.name ?? "チーム"}の順位（${standing.total}チーム中）`;
    element("standing-rank").textContent = `${standing.rank}位`;
    element("standing-score").textContent = `正解 ${scoreText(standing)}`;
  }
  const isMine = (name: string) => name === me.team?.name;
  element("top").replaceChildren(
    ...teams.map((team) =>
      rankingRow(team.rank, team.name, `${formatPoints(team.score)}点`, isMine(team.name), "（あなたのチーム）"),
    ),
  );
}

const formatPoints = (score: number) =>
  score.toLocaleString("ja-JP", { maximumFractionDigits: 1 });

function renderRanking(state: PlayerState) {
  if (state.sharedAnswer) return renderTeamRanking(state);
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
  const time = state.showAnswerTime ? standing?.time : undefined;
  const standingTime = element("standing-time");
  standingTime.hidden = time === undefined;
  standingTime.textContent =
    time === undefined ? "" : `正解した問題の回答時間 合計 ${formatTotalSeconds(time, standing!.correct)}`;
  element("team-standing").hidden = !team;
  if (team) {
    element("team-name").textContent = `${team.name}の順位`;
    element("team-rank").textContent = `${team.rank}位`;
  }

  const isMe = (entry: { rank: number; nickname: string }) =>
    entry.rank === standing?.rank && entry.nickname === me.nickname;
  const rows = entries.map((entry) =>
    rankingRow(entry.rank, entry.nickname, entry.eliminated ? `${scoreText(entry)}・脱落` : scoreText(entry), isMe(entry)),
  );
  // 上位に入っていなければ、自分の行を最後に足す
  if (standing && !entries.some(isMe)) {
    rows.push(rankingRow(standing.rank, me.nickname, scoreText(standing), true));
  }
  element("top").replaceChildren(...rows);
}

const withUnit = (value: number, unit: string | null) =>
  `${value.toLocaleString("ja-JP", { maximumFractionDigits: 6 })}${unit ? ` ${unit}` : ""}`;

function renderTiebreak(state: PlayerState, tiebreak: TiebreakView, model: Model) {
  const me = state.me!;
  const { unit } = tiebreak;
  // スクリーンが正解を出すまでは、時間が0の表示のまま待つ
  const result = model.holdingReveal ? null : tiebreak.result;
  const eligible = me.tiebreak !== null;
  const closed = state.phase !== "question" || model.remainingMs <= 0;
  const view = guessView(state, model.pending, model.receipt, model.remainingMs);
  // チーム戦はチームの同点を分ける。予想はチームで1つで、同じチームの誰が送ってもよい
  const team = state.mode === "team";
  const unitOf = team ? "チーム" : "人";

  element("tb-badge").textContent = result
    ? "同点決勝の結果"
    : eligible
      ? team
        ? "同点決勝（あなたのチームは対象です）"
        : "同点決勝（あなたは対象です）"
      : "同点決勝";
  element("tb-timer").hidden = !eligible || !!result;
  if (eligible) renderTimer(tiebreak, closed ? 0 : model.remainingMs);
  element("tb-text").textContent = tiebreak.text;

  // 出題が変わったら、前の入力を消す
  const input = element<HTMLInputElement>("guess");
  if (input.dataset.round !== String(tiebreak.round)) {
    input.dataset.round = String(tiebreak.round);
    input.value = view.value === null ? "" : String(view.value);
    element("guess-error").textContent = "";
  }
  element("guess-form").hidden = !eligible || !view.canAnswer;
  element("guess-unit").textContent = unit ?? "";
  element("guess-submit").textContent = team ? "この数値でチームの回答にする" : "この数値で回答する";

  const mine = element("tb-mine");
  mine.hidden = !eligible || view.canAnswer || !!result;
  element("tb-mine-label").textContent = team ? "チームの予想" : "あなたの予想";
  element("tb-value").textContent = view.value === null ? "—" : withUnit(view.value, unit);
  // 送った人。自分の返事を待つ間（`sending`）は、前に送った人の名前を出さない
  const by = view.delivery === "sent" ? (me.tiebreak?.by ?? null) : null;
  element("tb-by").textContent = by && !by.mine ? `${by.nickname}さんが送りました` : "";

  const changed = model.guessEdited && parseGuess(input.value) !== view.value;
  const mark = eligible && !result ? answerMark(state.phase, view, model.remainingMs, changed) : null;
  setFrame(mark);
  const unsent = mark === "unsent" || mark === "changed";
  element("guess-submit").classList.toggle("urge", unsent && parseGuess(input.value) !== null);

  const status = element("tb-status");
  status.dataset.mark = mark ?? "";
  status.hidden = !eligible || !!result;
  status.className = view.delivery;
  const how = team
    ? "チームで相談して、誰か1人が送ってください。予想はチームで1つです"
    : "数値を入力してください。正解に近い人が上の順位です";
  status.textContent =
    mark === "changed"
      ? "変更はまだ送信されていません"
      : mark === "sent"
        ? "✓ 回答を送信しました"
        : view.delivery === "late"
      ? view.value === null
        ? "時間内に届きませんでした"
        : "変更は間に合いませんでした"
      : view.delivery !== "none"
        ? STATUS_TEXT[view.delivery]
        : closed
          ? "未回答"
          : mark === "unsent"
            ? `まだ回答していません。${how}`
            : how;

  const spectating = element("tb-spectator");
  spectating.hidden = eligible || !!result;
  const count = tiebreak.groups.reduce((sum, group) => sum + group.count, 0);
  spectating.textContent = `同点の${count}${unitOf}が数値を予想しています。スクリーンをご覧ください`;

  element("tb-result").hidden = !result;
  if (!result) return;
  element("tb-answer").textContent = `正解は ${withUnit(result.answer, unit)}`;
  // チーム戦は、結果の中の自分のチームの行から順位を出す（`me.standing`は個人の順位）
  const teamGroup = team
    ? result.groups.find((group) => group.entries.some((entry) => entry.nickname === me.team?.name))
    : undefined;
  const teamEntry = teamGroup?.entries.find((entry) => entry.nickname === me.team?.name);
  const standing = team
    ? teamEntry && { rank: teamEntry.rank, total: teamGroup!.count }
    : me.standing;
  element("tb-standing").hidden = !eligible || !standing;
  if (standing) {
    element("tb-total").textContent = team
      ? `${me.team?.name ?? "あなたのチーム"}（${teamGroup!.rank}位の${standing.total}チーム中）`
      : `あなたの順位（${standing.total}人中）`;
    element("tb-rank").textContent = `${standing.rank}位`;
    const value = me.tiebreak?.value ?? null;
    element("tb-diff").textContent =
      value === null
        ? "未回答"
        : `${team ? "チームの予想" : "予想"} ${withUnit(value, unit)}（差 ${withUnit(Math.round(Math.abs(value - result.answer) * 1e6) / 1e6, null)}）`;
  }
  const isMine = (entry: { rank: number; nickname: string }) =>
    eligible &&
    (team
      ? entry.nickname === me.team?.name
      : entry.rank === standing?.rank && entry.nickname === me.nickname);
  element("tb-groups").replaceChildren(
    ...result.groups.flatMap((group) => [
      node("li", "heading", `${group.rank}位決定`),
      ...group.entries.map((entry) =>
        rankingRow(
          entry.rank,
          entry.nickname,
          entry.value === null ? "未回答" : withUnit(entry.value, unit),
          isMine(entry),
        ),
      ),
      ...(group.count > group.entries.length
        ? [node("li", "heading", `ほか${group.count - group.entries.length}${unitOf}`)]
        : []),
    ]),
  );
}

/** 足切りの結果。自分が通過したか、脱落したか */
function renderCut(state: PlayerState) {
  const cut = state.cut!;
  const me = state.me!;
  const passed = !me.eliminated;
  const score = me.sectionScore ?? null;
  element("cut-emoji").textContent = score === null ? "👀" : passed ? "🎉" : "😢";
  const heading = element("cut-heading");
  heading.className = score === null ? "" : passed ? "passed" : "out";
  heading.textContent = score === null ? "観戦中" : passed ? "通過！" : "ここで脱落";
  element("cut-card").hidden = score === null;
  if (score !== null) {
    element("cut-label").textContent = cutScoreLabel(cut.section);
    element("cut-score").textContent = `${score}点`;
    element("cut-rule").textContent = `${cut.minScore}点以上で通過${passed ? "" : `（あと${cut.minScore - score}点）`}`;
  }
  element("cut-message").textContent =
    score === null ? "足切りの後の参加のため、回答はできません" : passed ? `勝ち残り ${cut.survivors}人` : "ご参加ありがとうございました";
  element("cut-next").textContent = passed ? "次の問題もがんばってください" : "このあとは、この画面で観戦できます";
}

/** 問題文と回答時間だけの画面。選択肢は司会の合図まで出さない */
function renderStandby(state: PlayerState) {
  const standby = state.standby!;
  element("standby-number").textContent = `第${standby.number}問／全${standby.total}問`;
  const points = element("standby-points");
  points.hidden = standby.points === 1;
  points.textContent = `${standby.points}点問題`;
  element("standby-text").textContent = standby.text;
  element("standby-seconds").textContent = `${standby.seconds}秒`;
  const guide = element("standby-guide");
  guide.hidden = !standby.pick || state.me?.eliminated === true;
  if (standby.pick) {
    const { title, how } = pickGuide(standby.pick);
    element("standby-guide-title").textContent = title;
    element("standby-guide-how").textContent = how;
  }
  element("standby-note").textContent = state.me?.eliminated
    ? "観戦中（回答はできません）"
    : "司会の合図で選択肢が出ます";
}

/** 作った説明の元。状態は何度も届くので、変わったときだけ作り直す */
let introKey = "";

function renderIntro(state: PlayerState) {
  const intro = state.intro!;
  const key = JSON.stringify(intro);
  if (key === introKey) return;
  introKey = key;
  const text = introText(intro);
  element("intro-steps").replaceChildren(
    ...text.steps.map((step, index) => {
      const body = node("div", "", node("b", "", step.title), node("small", "", [step.strong, step.text].filter(Boolean).join("\n")));
      if (step.buttons) {
        body.append(node("div", "intro-buttons", ...["1", "2", "3", "4"].map((number, i) => node("span", `c${i + 1}`, number))));
      }
      return node("li", "", node("span", "intro-no", String(index + 1)), body);
    }),
  );
  const next = element("intro-next");
  next.hidden = text.next === null;
  next.textContent = text.next?.replace(/ /g, "") ?? "";
}

/** 右上の設定（復帰コード・画面の表示）の開閉。外側を押すかEscで閉じる */
export function setupSettingsMenu() {
  const button = element<HTMLButtonElement>("settings");
  const menu = element("settings-menu");
  const backdrop = element("settings-backdrop");
  const setOpen = (open: boolean) => {
    menu.hidden = backdrop.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => setOpen(menu.hidden));
  backdrop.addEventListener("click", () => setOpen(false));
  element("badge").addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || menu.hidden) return;
    setOpen(false);
    button.focus();
  });
}

/** 丸の色を見られない人のために読み上げる言葉 */
const CONNECTION_LABELS: Record<ConnectionStatus, string> = {
  connecting: "接続中…",
  open: "つながっています",
  reconnecting: "再接続中…",
};

export function render(model: Model, actions: Actions) {
  const { state, recoveryCode } = model;
  const hasIdentity = recoveryCode !== null;
  const screen = screenOf({ ...model, hasIdentity });
  const me = hasIdentity ? (state?.me ?? null) : null;

  // 大会が無ければつなぎ直さないので、接続の表示は出さない
  element("connection").hidden = model.missing === true;
  element("connection").dataset.status = model.connection;
  element("connection-text").textContent = CONNECTION_LABELS[model.connection];
  const identified = hasIdentity && state?.ended !== true && model.missing !== true;
  element("event-name").textContent = state?.configured && !model.missing ? state.title : "";
  element("my-name").hidden = !identified;
  element("my-name").textContent = me?.nickname ?? "";
  element("badge").hidden = !identified;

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
  renderTeamChoice(screen.name === "register" && model.teamCode === null && state?.mode === "team" ? state.teams : []);
  element("code").textContent = recoveryCode ?? "";
  element("code-name").textContent = me ? `ニックネーム「${me.nickname}」と一緒に使います。` : "";

  // 回答中の画面だけが、下で出し直す
  setFrame(null);
  if (!state) return;
  if (screen.name === "idle") {
    setTeam(element("team"), me?.team ?? undefined);
    element("count").textContent = String(state.participantCount);
  } else if (screen.name === "intro") {
    renderIntro(state);
  } else if (screen.name === "cut") {
    renderCut(state);
  } else if (screen.name === "standby") {
    renderStandby(state);
  } else if (screen.name === "question") {
    renderQuestion(state, state.question!, model, actions);
  } else if (screen.name === "reveal") {
    renderReveal(state, state.question!, model);
  } else if (screen.name === "tiebreak") {
    renderTiebreak(state, state.tiebreak!, model);
  } else if (screen.name === "ranking") {
    renderRanking(state);
  }
}
