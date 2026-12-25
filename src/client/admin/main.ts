/** 司会用画面。進行の操作・回答状況の表示・大会の管理。 */
import type {
  AccessKeyRequest,
  AdminCommand,
  AdminState,
  ApiResult,
  CreateEventResult,
  ExportKind,
  Phase,
  ScreenState,
  ThemeId,
} from "../../shared/protocol.js";
import { THEMES } from "../../shared/protocol.js";
import { cutCounts, type CutRule } from "../../shared/cut.js";
import { choiceSymbols } from "../common/choices.js";
import { decodePicks, formatCode } from "../../shared/picks.js";
import { connect, type Connection, type KeyValueStore } from "../common/connection.js";
import { imageUrl, picture } from "../common/picture.js";
import { createEventSound, ENABLE_ERRORS, skippedMessage } from "../common/sound.js";
import { applyTheme, setupColorMode } from "../common/theme.js";
import { THEME_LABELS } from "../common/theme-model.js";
import {
  adminPageUrl,
  adminStore,
  awaitingHighlight,
  browsingNumber,
  confirmationFor,
  correctRate,
  createdStore,
  cutAction,
  cutFormFor,
  cutRuleText,
  homeNumber,
  scoreDistribution,
  stepCut,
  withCutType,
  type CutForm,
  isAvailable,
  keptChoice,
  plannedAction,
  liveAlert,
  mainAction,
  nextNumber,
  nextScreen,
  nextTiebreak,
  pickedNumber,
  remaining,
  screenChoice,
  skipAction,
  stepBrowsing,
  tiePanel,
  viewOf,
  type AdminView,
  type Confirmation,
  type ScreenChoice,
} from "./model.js";
import { joinUrl } from "../screen/logic.js";
import { describeErrors, writeDraft } from "./editor-model.js";
import { setupMenu } from "./nav.js";
import { setupPlayers } from "./players.js";
import { soundStatus } from "./sound-status-model.js";

const PHASE_LABELS: Record<Phase, string> = {
  idle: "待機中",
  question: "出題中",
  closed: "締め切り",
  reveal: "正解発表",
  ranking: "ランキング表示中",
};

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

/** 参加者が入力した名前を扱うので、`innerHTML`は使わない */
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) created.className = className;
  created.append(...children);
  return created;
}

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function tabStore(): KeyValueStore | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

const store = adminStore(localStore());
const pendingCreated = createdStore(tabStore());

let eventId = "";
let connection: Connection | null = null;
let state: AdminState | null = null;
let receivedAt = 0;
let sending = false;
/** 画面が切り替わった直後は、同じ場所の次のボタンを続けて押せないようにする */
let lockedUntil = 0;
let shownList = "";
let shownRanking = "";
let shownTie = "";
/** 問題のカードで他の問題を見ている番号（この画面だけ）。普段の表示は`null` */
let browsing: number | null = null;
/** 問題の一覧で「次に出す」に選んだ問題（この画面だけ） */
let picked: number | null = null;
/** モーダルで選んだ、次に映すもの（この画面だけ）。大きなボタンを押すまで送らない */
let planned: ScreenChoice | null = null;
/** 足切りの条件の入力（この画面だけ） */
let cutForm: CutForm | null = null;

/** 画面を描き直すたびに画像がちらつかないように、作った枠を使い回す */
const thumbnails = new Map<string, HTMLElement>();

function thumbnail(imageId: string, index: number) {
  const url = imageUrl(eventId, imageId);
  // 同じ画像を2つの選択肢に使う設定でも、枠は別にする
  const key = `${index}:${url}`;
  let box = thumbnails.get(key);
  if (!box) thumbnails.set(key, (box = picture(url, "選択肢の画像")));
  return box;
}

/** 今出ている問題（通常の問題か同点決勝） */
const asking = (of: AdminState | null) => of?.question ?? of?.tiebreak ?? null;

const number = (value: number, unit: string | null = null) =>
  `${value.toLocaleString("ja-JP", { maximumFractionDigits: 6 })}${unit ? ` ${unit}` : ""}`;

const apiUrl = (path: string) => `/api/events/${eventId}/${path}`;
const editorUrl = (id: string) => `/admin/config?event=${id}`;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 15_000);
  try {
    const response = await fetch(apiUrl(path), {
      ...init,
      headers: { Authorization: `Bearer ${store.keyFor(eventId) ?? ""}` },
      signal: abort.signal,
    });
    if (response.status === 401) rejectKey();
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

// ---- 通知と確認 ----

let toastTimer: ReturnType<typeof setTimeout> | undefined;

function toast(message: string, failed = false) {
  const box = element("toast");
  box.textContent = message;
  box.classList.toggle("failed", failed);
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), failed ? 8000 : 3000);
}

/** 確認ダイアログ。`type`を渡すと、その文字を入力するまで実行できない。 */
function ask({ title, body, ok }: Confirmation, type?: string): Promise<boolean> {
  const dialog = element<HTMLDialogElement>("dialog");
  if (dialog.open) return Promise.resolve(false);
  const input = element<HTMLInputElement>("dialog-input");
  const button = element<HTMLButtonElement>("dialog-ok");
  element("dialog-title").textContent = title;
  element("dialog-body").textContent = body;
  button.textContent = ok;
  element("dialog-input-field").hidden = type === undefined;
  element("dialog-input-label").textContent = `確認のため大会ID「${type}」を入力`;
  input.value = "";
  input.oninput = () => (button.disabled = input.value !== type);
  button.disabled = type !== undefined;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
  });
}

// ---- 操作 ----

async function send(command: AdminCommand) {
  if (!state || sending) return;
  const current = asking(state);
  const left = current
    ? Math.min(remaining(current, Date.now() - receivedAt).limitMs, current.seconds * 1000)
    : 0;
  const confirmation = confirmationFor(command, state, left);
  const target = eventId;
  if (confirmation && !(await ask(confirmation))) return;
  if (target !== eventId) return;

  // 操作の結果が見えるように、今の問題の表示へ戻す。出題は、新しい問題が届くまで下見のままにする
  // （先に戻すと、送っている間だけ大きなボタンが「次の問題を確認」に戻る）
  if (command.type !== "start") browsing = null;
  planned = null;
  sending = true;
  render();
  try {
    const response = await api("commands", { method: "POST", body: JSON.stringify(command) });
    const result = (await response.json()) as ApiResult;
    if (!result.ok) toast(result.error, true);
    connection?.refresh();
  } catch {
    toast("通信できませんでした。画面の状態を確かめてから、もう一度押してください", true);
    connection?.refresh();
  } finally {
    sending = false;
    render();
  }
}

/** カラーテーマを変える。進行の操作ではないので、確認も下見の解除もしない */
async function sendTheme(theme: ThemeId) {
  if (!state || sending) return;
  sending = true;
  render();
  try {
    const response = await api("commands", { method: "POST", body: JSON.stringify({ type: "theme", theme }) });
    const result = (await response.json()) as ApiResult;
    if (!result.ok) toast(result.error, true);
    else toast(`カラーテーマを「${THEME_LABELS[theme]}」にしました`);
    connection?.refresh();
  } catch {
    toast("通信できませんでした。もう一度押してください", true);
    connection?.refresh();
  } finally {
    sending = false;
    render();
  }
}

function renderThemes(current: AdminState) {
  const chosen = current.theme ?? THEMES[0];
  for (const button of element("themes").querySelectorAll<HTMLButtonElement>("button")) {
    const selected = button.dataset.theme === chosen;
    button.setAttribute("aria-pressed", String(selected));
    button.disabled = !selected && sending;
    button.querySelector("small")!.textContent = selected ? "使用中" : button.dataset.theme === THEMES[0] ? "既定" : "";
  }
}

async function loadConfig(file: File) {
  try {
    const response = await api("config", { method: "PUT", body: await file.text() });
    const result = (await response.json()) as ApiResult;
    if (result.ok) toast("設定を読み込みました");
    else {
      await ask({
        title: "設定を読み込めませんでした",
        body: [result.error, ...describeErrors(result.details ?? [])].join("\n"),
        ok: "閉じる",
      });
    }
    connection?.refresh();
  } catch {
    toast("通信できませんでした", true);
  }
}

async function download(kind: ExportKind) {
  try {
    const response = await api(`export?kind=${kind}`);
    if (!response.ok) {
      toast(((await response.json()) as { error: string }).error, true);
      return;
    }
    // text()はBOMを取り除くので、バイト列のまま保存する
    const url = URL.createObjectURL(await response.blob());
    const link = node("a");
    link.href = url;
    link.download = `${eventId}-${kind}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch {
    toast("通信できませんでした", true);
  }
}

async function deleteEvent() {
  const target = eventId;
  const confirmed = await ask(
    {
      title: "大会のデータを削除",
      body: "設定・参加者・回答・順位を消します。大会名・問題数・参加者数は、開催の記録として大会の一覧に残ります。元に戻せません。先にCSVを保存してください。",
      ok: "削除する",
    },
    target,
  );
  if (!confirmed || target !== eventId) return;
  try {
    const response = await api("data", { method: "DELETE" });
    // 入力ページの下書きにも問題と正解が残るので、一緒に消す
    if (response.ok) writeDraft(localStore(), target, null);
    if (response.ok) toast("大会のデータを削除しました");
    else toast("削除できませんでした", true);
    connection?.refresh();
  } catch {
    toast("通信できませんでした。削除できたかを画面で確かめてください", true);
  }
}

// ---- 効果音 ----

const sound = createEventSound();
/** 効果音の読み込み中。途中で状態が届いて描き直しても、切り替えを押せないままにする */
let soundLoading = false;

/**
 * 見出しの効果音のチップと小窓（#284）。この端末のオン・オフと、ほかの端末（スクリーン・ほかの司会用画面）で
 * 鳴っているかを出す
 */
function renderSoundButton(message?: string) {
  const status = soundStatus(sound.enabled, state?.soundOn);
  const button = element<HTMLButtonElement>("sound-button");
  button.classList.toggle("on", status.on);
  button.setAttribute("aria-label", status.description);
  button.querySelector(".sound-label")!.textContent = status.label;

  const toggle = element<HTMLButtonElement>("sound-toggle");
  toggle.disabled = soundLoading;
  toggle.setAttribute("aria-checked", String(sound.enabled));
  if (soundLoading) element("sound-message").textContent = "読み込み中…";
  else if (message !== undefined) element("sound-message").textContent = message;
  element("sound-overlap").hidden = !status.overlap;
  element("sound-list").replaceChildren(
    ...status.rows.map((row) => {
      const item = node("li", row.on ? "on" : "");
      item.append(node("span", "", row.name), node("span", "", row.value));
      return item;
    }),
  );
}

async function toggleSound() {
  if (sound.enabled) {
    sound.disable();
    connection?.setSound(false);
    return renderSoundButton("");
  }
  soundLoading = true;
  renderSoundButton();
  const target = eventId;
  const result = await sound.enable(target, store.keyFor(target));
  // 別の大会へ移った後の結果は捨てる（読み込み中の印は`open`が戻す）
  if (target !== eventId) return;
  soundLoading = false;
  if (result !== "ok") return renderSoundButton(ENABLE_ERRORS[result]);
  connection?.setSound(true);
  renderSoundButton(sound.skipped.length > 0 ? skippedMessage(sound.skipped) : "");
}

function openSoundPanel(opened: boolean) {
  element("sound-panel").hidden = !opened;
  element("sound-button").setAttribute("aria-expanded", String(opened));
}

// ---- 司会画面のURL ----

const COPY_LABEL = "URLをコピー";
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

function resetCopyButtons() {
  clearTimeout(copiedTimer);
  for (const button of document.querySelectorAll(".copy-url")) button.textContent = COPY_LABEL;
}

async function copyAdminUrl(button: Element) {
  const text = button.closest(".url-share")!.querySelector(".admin-url")!;
  resetCopyButtons();
  try {
    await navigator.clipboard.writeText(text.textContent!);
    button.textContent = "コピーしました ✓";
    copiedTimer = setTimeout(resetCopyButtons, 3000);
  } catch {
    // httpで開いた場合などはコピーできないので、選択した状態にして手でコピーしてもらう
    getSelection()?.selectAllChildren(text);
    toast("コピーできませんでした。選択されたURLを手でコピーしてください", true);
  }
}

// ---- 表示 ----

function renderTimers() {
  const question = asking(state);
  const elapsed = Date.now() - receivedAt;

  if (question && state?.phase === "question") {
    const { limitMs, graceMs } = remaining(question, elapsed);
    element("time-label").textContent = limitMs > 0 ? "残り時間" : "猶予時間の残り";
    const left = limitMs > 0 ? Math.min(limitMs, question.seconds * 1000) : graceMs;
    element("time").textContent = `${Math.ceil(left / 1000)}秒`;
  } else {
    element("time-label").textContent = "残り時間";
    element("time").textContent = question ? "0秒" : "—";
  }
}

/** チームの色の点 */
function colorDot(color: string) {
  const dot = node("span", "dot");
  dot.style.background = color;
  return dot;
}

/** 同点決勝の対象の数え方。チーム戦はチームの同点を分ける */
const targetUnit = (state: AdminState) => (state.mode === "team" ? "チーム" : "人");

/** 同点決勝の出題中・発表中の、対象（チーム戦はチーム）と予想値。チーム戦は送った人も出す */
function renderGuesses(current: AdminState) {
  const { tiebreak, tiebreakGuesses } = current;
  element("guesses-table").hidden = !tiebreak;
  if (!tiebreak) return;
  const { unit, result } = tiebreak;
  const team = current.mode === "team";
  const rows = result
    ? result.groups.flatMap((group) => group.entries)
    : (tiebreakGuesses ?? []);
  element("guesses-rank").textContent = result ? "決まった順位" : "いまの順位";
  element("guesses-by").hidden = !team;
  element("guesses").replaceChildren(
    ...rows.map((row) =>
      node(
        "tr",
        "",
        node("td", "grow", ...(row.color ? [colorDot(row.color)] : []), row.nickname),
        node("td", "", `${row.rank}位`),
        node("td", "", row.value === null ? "—" : number(row.value, unit)),
        ...(team ? [node("td", "", row.by ?? "")] : []),
      ),
    ),
  );
}

/** 問題のカードの上の切り替え。他の問題を見ている間は、そのことが分かる見た目にする */
function renderPager(current: AdminState) {
  const home = homeNumber(current);
  const total = current.questions.length;
  const shown = browsing ?? home;
  element("pager").hidden = !current.configured || !!current.ended || total === 0;
  element("question-card").classList.toggle("peek", browsing !== null);

  const position = element("position");
  position.classList.toggle("now", browsing === null);
  const title =
    browsing === null && current.tiebreak
      ? "同点決勝"
      : shown === null
        ? `全${total}問`
        : `第${shown}問 / ${total}問`;
  const note =
    browsing === null
      ? current.question || current.tiebreak
        ? "● 今の問題"
        : current.standby
          ? "● 問題だけ出しています"
        : home
          ? "● 次に出る問題"
          : "● 全問を出題しました"
      : browsing === nextNumber(current)
        ? "次に出る問題"
        : current.questions[browsing - 1]!.asked
          ? "出題済み"
          : "未出題";
  // 同じ内容を書き直すと、読み上げが繰り返される
  const [label, small] = [position.querySelector("b")!, position.querySelector("small")!];
  if (label.textContent !== title) label.textContent = title;
  if (small.textContent !== note) small.textContent = note;

  element<HTMLButtonElement>("prev-question").disabled = stepBrowsing(current, browsing, -1) === undefined;
  element<HTMLButtonElement>("next-question").disabled = stepBrowsing(current, browsing, 1) === undefined;

  element("peek-bar").hidden = browsing === null;
  element("peek-back").textContent =
    current.question || current.tiebreak || current.standby
      ? "今の問題に戻る"
      : home
        ? "次に出る問題に戻る"
        : "元の表示に戻る";
  const alert = browsing === null ? null : liveAlert(current);
  element("peek-live").hidden = alert === null;
  element("peek-live").textContent = alert ?? "";
}

function renderLive(current: AdminState) {
  browsing = browsingNumber(current, browsing);
  renderPager(current);
  const peeked = browsing === null ? null : current.questions[browsing - 1]!;
  // 他の問題を見ている間は、今の問題の回答数などは出さない
  const question = peeked ? null : current.question;
  const tiebreak = peeked ? null : current.tiebreak;
  const next = current.standby?.number ?? picked ?? nextNumber(current);
  const upcoming =
    peeked ?? (!question && !tiebreak && current.configured && next ? current.questions[next - 1]! : null);
  const shown = question
    ? { text: question.text, choices: question.choices, images: question.images }
    : upcoming
      ? { text: upcoming.text, choices: upcoming.choices, images: upcoming.images }
      : null;

  const tag = element("phase");
  tag.textContent = peeked
    ? "下見"
    : current.ended
      ? "削除済み"
      : current.standby
        ? "問題だけ表示中"
        : `${tiebreak ? "同点決勝・" : ""}${PHASE_LABELS[current.phase]}`;
  tag.className = peeked ? "tag" : `tag ${current.phase}`;
  // 第何問かは、上の切り替えに出る
  element("number").textContent = tiebreak
    ? `同点決勝の問題${tiebreak.number}`
    : question
      ? `${question.points}点`
      : upcoming
        ? `${upcoming.points}点・${upcoming.seconds}秒`
        : "";
  // 設定を読み込む前は、司会画面のURLを出して読み込みへ案内する
  const setup = !current.configured && !current.ended;
  element("setup").hidden = !setup;
  const deciding = current.canSetAccessKey && !current.hasAccessKey;
  element("access-form").hidden = !deciding;
  element("access-done").hidden = !(current.canSetAccessKey && current.hasAccessKey);
  element("load-label").textContent = deciding
    ? "2. 問題などの設定を入力してください"
    : "次に、問題などの設定を入力してください。";
  element("setup-edit").classList.toggle("blue", !deciding);
  element("question").hidden = setup;
  element("ended-link").hidden = !current.ended;
  element("question").textContent = current.ended
    ? "この大会のデータは削除されました。設定を入力するか読み込むと、同じ大会IDで使い直せます。"
    : tiebreak
        ? `${tiebreak.text}（正解 ${number(current.tiebreakQuestions[tiebreak.number - 1]!.answer, tiebreak.unit)}）`
        : (shown?.text ?? "全問を出題しました。");
  element("stats").hidden = !!peeked || !asking(current);
  const targets = tiebreak?.groups.reduce((sum, group) => sum + group.count, 0);
  const unit = current.sharedAnswer ? "チーム" : "人";
  element("answered-label").textContent = tiebreak
    ? current.mode === "team"
      ? "回答数 / 対象チーム"
      : "回答数 / 対象"
    : current.sharedAnswer
      ? "回答数 / チーム"
      : "回答数 / 参加者";
  element("answered").textContent = `${current.answeredCount} / ${targets ?? current.answerTargets}`;
  const rate = correctRate(current);
  element("rate").replaceChildren(
    ...(rate ? [`${rate.percent}%`, node("em", "", `${rate.count}${unit}`)] : ["—"]),
  );
  renderGuesses(current);
  if (peeked) element("guesses-table").hidden = true;

  const list = element("choices");
  list.replaceChildren();
  list.classList.toggle("pictures", !!shown?.images);
  const pick = question ? question.pick : upcoming?.pick;
  list.classList.toggle("ordered", pick?.kind === "order");
  const combos = element("combos");
  combos.replaceChildren();
  combos.hidden = true;
  if (shown) {
    const { symbols, marksOnly } = choiceSymbols(shown.choices, shown.images);
    const answer = (question ? current.current?.answer : upcoming?.answer) ?? 0;
    // 複数選択・順番選択の正解は番号を並べた数字（#248）
    const correct = pick ? decodePicks(answer) : [answer];
    const counts = question ? (current.current?.counts ?? []) : null;
    const max = Math.max(1, ...(counts ?? []));
    /** 順番選択で、スクリーンに出した位置の数。下見・出題前は全部を出したものとして並べる */
    const revealed = question && pick?.kind === "order" ? (current.phase === "reveal" ? (current.reveal?.shown ?? 0) : 0) : correct.length;
    // 順番選択は正しい順に並べる（スクリーンも正解発表では順に並べ替える）
    const order = pick?.kind === "order" && correct.length === shown.choices.length ? correct.map((pick) => pick - 1) : shown.choices.map((_, index) => index);
    for (const index of order) {
      const choice = shown.choices[index]!;
      const position = correct.indexOf(index + 1);
      const right = position >= 0 && (pick?.kind !== "order" || position < revealed);
      const bar = node("div", "bar");
      if (counts) {
        const fill = node("i", `k${index + 1}`);
        fill.style.width = `${((counts[index] ?? 0) / max) * 100}%`;
        bar.append(fill);
      }
      bar.append(node("span", "", marksOnly ? "" : choice));
      if (right && pick?.kind !== "order") bar.append(node("span", "", node("b", "", "✓ 正解")));
      const badge =
        pick?.kind === "order"
          ? [node("span", position >= 0 && position < revealed ? "obadge" : "obadge pending", position >= 0 ? `${position + 1}番目` : "—")]
          : [];
      list.append(
        node(
          "li",
          right ? "correct" : "",
          node("span", `mark k${index + 1}`, symbols[index]!),
          ...badge,
          ...(shown.images
            ? [shown.images[index] ? thumbnail(shown.images[index], index) : node("span")]
            : []),
          bar,
          node("span", "count", counts ? `${counts[index] ?? 0}${unit}` : ""),
        ),
      );
    }
    // 組み合わせ（並び）ごとの人数。回答のあったものを多い順に全部出す
    const rows = question && pick ? (current.current?.combos ?? []) : [];
    if (rows.length > 0) {
      combos.hidden = false;
      const separator = pick?.kind === "order" ? "→" : "";
      combos.append(
        node("p", "sub-h", `${pick?.kind === "order" ? "並び" : "組み合わせ"}ごと（多い順・${rows.length}通り）`),
        node(
          "ol",
          "",
          ...rows.map((combo, rank) =>
            node(
              "li",
              combo.code === answer ? "correct" : "",
              node("span", "rk", String(rank + 1)),
              node(
                "span",
                "cmb",
                ...decodePicks(combo.code).flatMap((number, at) => [
                  ...(at > 0 && separator ? [separator] : []),
                  node("span", `mark k${number}`, symbols[number - 1] ?? String(number)),
                ]),
                ...(combo.code === answer ? [node("b", "", "✓ 正解")] : []),
              ),
              node("b", "", `${combo.count}${unit}`),
            ),
          ),
        ),
      );
    }
  }
  const note = question ? current.questions[question.number - 1]?.note : upcoming?.note;
  element("note").textContent = note ? `解説: ${note}` : "";
  renderTimers();
}

/** 条件を決めている足切りのボタン。決めていなければ`null` */
function cuttingAction(current: AdminState) {
  // モーダルで映すものを選んでいる間は、そちらを優先する
  return planned === null && current.cutting && cutForm?.open && browsing === null
    ? cutAction(current.cutting, cutForm)
    : null;
}

function renderCut(current: AdminState) {
  cutForm = cutFormFor(current, cutForm);
  const candidate = cutForm && current.cutting;
  const done = current.phase !== "question" && current.phase !== "closed" ? (current.lastCut ?? null) : null;
  const editing = !!(candidate && cutForm!.open);
  element("cut").hidden = browsing !== null || (!candidate && !done);
  element("cut-closed").hidden = !candidate || editing;
  element("cut-form").hidden = !editing;
  element("cut-done").hidden = !done || editing;
  const range = (from: number, to: number) => (from === to ? `第${from}問` : `第${from}〜${to}問`);
  element("cut-title").textContent = editing
    ? `足切り（第${candidate!.section}回・${range(candidate!.from, candidate!.to)}・満点${candidate!.max}点）`
    : done
      ? `足切り（第${done.section}回・${range(done.from, done.to)}）`
      : "足切り";

  const locked = sending || Date.now() < lockedUntil;
  if (done) {
    element("cut-done-rule").textContent = cutRuleText(done);
    element("cut-done-in").textContent = `${done.survivors}人`;
    element("cut-done-out").textContent = `${done.eliminated}人`;
    element<HTMLButtonElement>("cut-show").hidden = !!current.cut;
    element<HTMLButtonElement>("cut-show").disabled = locked;
    element<HTMLButtonElement>("cut-undo").disabled = locked;
  }
  if (!editing) return;

  const { rule } = cutForm!;
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-cut-type]")) {
    button.setAttribute("aria-pressed", String(button.dataset.cutType === rule.type));
  }
  const [before, after] = element("cut-rule").querySelectorAll("span");
  before!.textContent = rule.type === "percent" ? "下位" : "";
  element("cut-rule").querySelector("b")!.textContent = String(rule.value);
  after!.textContent = rule.type === "percent" ? "% が脱落" : "点以上なら通過";
  const low = rule.type === "percent" ? rule.value <= 5 : rule.value <= 0;
  const high = rule.type === "percent" ? rule.value >= 95 : rule.value >= candidate!.max;
  element<HTMLButtonElement>("cut-minus").disabled = low;
  element<HTMLButtonElement>("cut-plus").disabled = high;

  const { minScore, survivors, eliminated } = cutCounts(candidate!.scores, rule);
  const distribution = scoreDistribution(candidate!.scores);
  const most = Math.max(1, ...distribution.map((row) => row.count));
  const firstOut = distribution.find((row) => row.score < minScore);
  element("cut-dist").replaceChildren(
    ...distribution.map((row) => {
      const bar = node("i");
      bar.style.width = `${(row.count / most) * 100}%`;
      return node(
        "li",
        [row.score < minScore ? "out" : "", row === firstOut ? "border" : ""].join(" ").trim(),
        node("span", "", `${row.score}点`),
        node("span", "", bar),
        node("em", "", `${row.count}人`),
      );
    }),
  );
  element("cut-now").textContent = String(candidate!.scores.length);
  element("cut-in").textContent = String(survivors);
  element("cut-out").textContent = String(eliminated);
  element("cut-note").textContent =
    rule.type === "percent"
      ? `ボーダーは${minScore}点になります。同点の人は落とさないので、ちょうど${rule.value}%にはならないことがあります。`
      : "";
}

function setCutForm(update: (form: CutForm) => CutForm) {
  if (!cutForm) return;
  cutForm = update(cutForm);
  render();
}

function renderOps(current: AdminState) {
  const cutting = cuttingAction(current);
  const override = plannedAction(current, planned);
  const action = cutting ?? override ?? mainAction(current, picked);
  const main = element<HTMLButtonElement>("main-action");
  const locked = sending || Date.now() < lockedUntil;
  main.querySelector("span")!.textContent = action?.label ?? "—";
  main.querySelector("small")!.textContent =
    action?.sub ?? (current.configured ? "全問を出題しました" : "設定を入力してください");
  main.disabled = locked || !action || !!cutting?.disabled;
  element("next-frame").closest("figure")!.classList.toggle("planned", !!override);
  const step = cutting || override ? null : mainAction(current, picked);
  main.classList.toggle("ready", !!step?.ready);
  main.classList.toggle("go", !!step?.go);
  const skip = cutting ? null : override ? { label: "やめる（元の操作に戻す）" } : skipAction(current, picked);
  const skipButton = element<HTMLButtonElement>("skip-action");
  skipButton.hidden = !skip;
  skipButton.textContent = skip?.label ?? "";
  skipButton.disabled = locked;
  const chosen = screenChoice(current);
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-command]")) {
    const type = button.dataset.command as AdminCommand["type"];
    const selected = button.closest(".screen-choice") ? type === chosen : null;
    if (selected !== null) button.setAttribute("aria-pressed", String(selected));
    // 選ばれている方は、薄くせずに今映しているものとして見せる（押しても何もしない）
    button.disabled = !selected && (locked || !isAvailable(type, current));
  }
  const unusable = !current.configured || !!current.ended;
  element<HTMLButtonElement>("next-open").disabled = unusable;
  element<HTMLButtonElement>("next-more").disabled = unusable;
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-next]")) {
    const type = button.dataset.next as ScreenChoice;
    const selected = type === (planned ?? chosen);
    button.setAttribute("aria-pressed", String(selected));
    button.querySelector("small")!.textContent = !selected ? "" : planned ? "● 選択中" : "● 映っています";
    // 「進行中」は、選ぶのをやめる意味でいつでも押せる
    button.disabled = !selected && type !== "resume" && (locked || !isAvailable(type, current));
  }
}

/** モーダルで映すものを選ぶ。送るのは大きなボタンを押してから */
function plan(choice: ScreenChoice | null) {
  if (!state) return;
  planned = keptChoice(state, choice);
  browsing = null;
  element<HTMLDialogElement>("next-dialog").close();
  // 大きなボタンの中身が替わるので、押そうとしていた操作と取り違えないようにする
  lockOps();
  render();
}

function renderQuestions(current: AdminState) {
  const number = current.question?.number ?? current.standby?.number;
  const cutAfter = current.lastCut?.to ?? 0;
  // 中身が変わったときだけ作り直す（押している途中のボタンが差し替わらないように）
  const key = JSON.stringify([current.questions, number, picked, cutAfter, current.standby?.number]);
  if (key === shownList) return;
  shownList = key;

  element("questions").replaceChildren(
    ...current.questions.map((question) => {
      const { symbols } = choiceSymbols(question.choices, question.images);
      const chosen = question.number === picked;
      const standing = question.number === current.standby?.number;
      const button = node(
        "button",
        chosen ? "mini on" : "mini",
        standing ? "表示中" : chosen ? "次に出す ✓" : question.asked ? "出し直す" : "次に出す",
      );
      button.type = "button";
      button.setAttribute("aria-pressed", String(chosen));
      // 足切りを発表したセクションの問題は、取り消すまで出せない
      button.disabled = standing || question.number <= cutAfter;
      button.addEventListener("click", () => pick(chosen ? null : question.number));
      return node(
        "tr",
        chosen ? "picked" : question.number === number ? "current" : "",
        node("td", "", String(question.number)),
        node("td", "grow", question.text),
        node("td", "", question.pick ? formatCode(question.pick.kind, question.answer, symbols) : symbols[question.answer - 1]!),
        node("td", "wide-only", String(question.points)),
        node("td", "", question.asked ? String(question.answeredCount) : "—"),
        node("td", "", question.revealed ? "済" : "未"),
        node("td", "", button),
      );
    }),
  );
}

/** 一覧から、次に出す問題を選ぶ。出すのは大きなボタンを押してから */
function pick(number: number | null) {
  picked = number;
  planned = null;
  browsing = null;
  // 大きなボタンの中身が替わるので、押そうとしていた操作と取り違えないようにする
  lockOps();
  render();
}

/** 「次の画面」に渡した最後の内容 */
function renderNext(current: AdminState) {
  const cutting = cuttingAction(current);
  const next = cutting ? { note: "脱落の発表" } : nextScreen(current, picked, planned);
  const note = element("next-note");
  note.hidden = "screen" in next;
  note.textContent = "note" in next ? next.note : "";
  nextState = "screen" in next ? next.screen : null;
  postNext();
}

let nextState: ScreenState | null = null;

function postNext() {
  const frame = element("next-frame").querySelector("iframe");
  if (!frame?.contentWindow || !nextState) return;
  frame.contentWindow.postMessage({ type: "quiz-live:next-screen", state: nextState }, location.origin);
}

function renderTie(current: AdminState) {
  const panel = tiePanel(current);
  const canOpen = isAvailable("openTiebreak", current);
  const key = JSON.stringify([panel, canOpen, current.ties, current.tiebreakQuestions]);
  if (key === shownTie) return;
  shownTie = key;

  const box = element("tie");
  box.hidden = !panel;
  if (!panel) return;
  box.classList.toggle("urgent", panel.urgent);
  element("tie-title").textContent = panel.title;
  element("tie-note").textContent = panel.note;
  element("tie-groups").replaceChildren(
    ...current.ties.map((tie) => {
      // チーム戦はチームの同点。名前に色の点を添える
      const shown = tie.members.slice(0, 5).flatMap((member, index) => [
        index > 0 ? "、" : "",
        ...(member.color ? [colorDot(member.color)] : []),
        member.name,
      ]);
      return node(
        "li",
        "",
        `${tie.rank}位が `,
        node("b", "", String(tie.members.length)),
        ` ${targetUnit(current)}`,
        node("small", "", ...shown, tie.members.length > 5 ? " ほか" : ""),
      );
    }),
  );
  const next = nextTiebreak(current);
  const count = current.ties.reduce((sum, tie) => sum + tie.members.length, 0);
  element("tie-questions").replaceChildren(
    ...current.tiebreakQuestions.map((question) => {
      const primary = question.number === next?.number && count > 0;
      const button = node(
        "button",
        primary ? "mini gold" : "mini",
        question.asked ? "出し直し" : primary ? `対象の${count}${targetUnit(current)}に出題` : "出題",
      );
      button.type = "button";
      // 反映済みの問題は、出し直すと同点が戻るので押せる
      button.disabled = !canOpen || (count === 0 && !question.revealed);
      button.addEventListener(
        "click",
        () => void send({ type: "openTiebreak", number: question.number }),
      );
      return node(
        "tr",
        "",
        node(
          "td",
          "grow",
          question.q,
          node(
            "small",
            "",
            `正解 ${number(question.answer, question.unit)}・${question.revealed ? "反映済み" : question.asked ? "出題済み" : "未出題"}`,
          ),
        ),
        node("td", "", button),
      );
    }),
  );
}

function renderRanking(current: AdminState) {
  const { entries, teams, final } = current.ranking;
  const key = JSON.stringify(current.ranking);
  if (key === shownRanking) return;
  shownRanking = key;

  const kind = final ? "最終" : "途中経過";
  element("team-ranking").hidden = !teams?.length;
  element("team-heading").textContent = `チームの順位（${kind}）`;
  element("teams").replaceChildren(
    ...(teams ?? []).map((team) => {
      const dot = colorDot(team.color);
      return node(
        "tr",
        "",
        node("td", "", String(team.rank)),
        node("td", "grow", dot, `${team.name}（${team.members}人）`),
        // 平均点は割り切れないことがある
        node("td", "", `${Math.round(team.score * 100) / 100}点`),
      );
    }),
  );
  // 1チーム1回答は個人の順位が無い
  element("rank-heading").hidden = current.sharedAnswer;
  element("rank-heading").textContent = `個人の上位（${kind}）`;
  element("rank-empty").hidden = entries.length > 0 || (current.sharedAnswer && !!teams?.length);
  element("individuals").replaceChildren(
    ...entries.map((entry) =>
      node(
        "tr",
        "",
        node("td", "", String(entry.rank)),
        node("td", "grow", entry.nickname, ...(entry.eliminated ? [node("span", "out-label", "脱落")] : [])),
        node("td", "", entry.teamName ?? ""),
        node("td", "", `${entry.score}点`),
      ),
    ),
  );
}

function render() {
  if (!state) return;
  picked = pickedNumber(state, picked);
  planned = keptChoice(state, planned);
  element("title").textContent = state.configured ? state.title : "（未設定の大会）";
  const { player, screen, admin } = state.connections;
  element("connections").textContent = `接続 参加者${player}・スクリーン${screen}・司会${admin}`;
  // スマホのヘッダーは人数だけにする（#237）
  const participantsLabel = document.createElement("span");
  participantsLabel.className = "wide-only";
  participantsLabel.textContent = "参加者 ";
  element("participants").replaceChildren(participantsLabel, `${state.participantCount}人`);
  element("export-teams").hidden = state.mode !== "team";
  element("export-ranking").hidden = state.sharedAnswer;
  const changeKey = element("change-key");
  element("key-card").hidden = !state.canSetAccessKey;
  changeKey.textContent = state.hasAccessKey ? "アクセスキーを変える" : "アクセスキーを決める";
  renderLive(state);
  renderCut(state);
  renderOps(state);
  renderNext(state);
  renderQuestions(state);
  renderTie(state);
  renderRanking(state);
  renderThemes(state);
  applyTheme(state.theme, localStore());
  renderAlert();
  if (view === "players") players.update(state);
}

/** 問題のカードに出す問題を前後に移す。移れなければ`false` */
function browse(step: -1 | 1): boolean {
  const to = state ? stepBrowsing(state, browsing, step) : undefined;
  if (to === undefined) return false;
  browsing = to;
  render();
  return true;
}

/** しばらく進行の操作を押せなくする */
function lockOps() {
  lockedUntil = Date.now() + 700;
  setTimeout(render, 720);
}

// ---- 画面の切り替え ----

for (const theme of THEMES) {
  const button = node(
    "button",
    "theme-opt",
    node("span", "swatch", node("i")),
    node("span", "label", node("b", "", THEME_LABELS[theme]), node("small")),
  );
  button.type = "button";
  button.dataset.theme = theme;
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-pressed") !== "true") void sendTheme(theme);
  });
  element("themes").append(button);
}
setupColorMode(element<HTMLButtonElement>("color-mode"), localStore(), { withLabel: true });

const closeMenu = setupMenu();
// 画面の下に固定する操作の帯（スマホ幅）に隠れないよう、下の余白を帯の高さに合わせる
const ops = document.querySelector<HTMLElement>(".ops")!;
new ResizeObserver(() => element("app-view").style.setProperty("--ops-height", `${ops.offsetHeight}px`)).observe(ops, { box: "border-box" });
const players = setupPlayers({
  load: () => api("players"),
  eventId: () => eventId,
});
let view: AdminView = "live";

/** 進行以外の画面でも、締め切りなどの操作が要ることに気付けるようにする */
function renderAlert() {
  const text = state && view !== "live" ? liveAlert(state) : null;
  element("live-alert").hidden = text === null;
  element("live-alert").querySelector("span")!.textContent = text ?? "";
}

function showView() {
  const previous = view;
  view = viewOf(location.hash);
  document.querySelector("#app-view > main")!.toggleAttribute("hidden", view !== "live");
  element("view-players").hidden = view !== "players";
  element("view-settings").hidden = view !== "settings";
  element("view-results").hidden = view !== "results";
  element("app-view").dataset.view = view;
  for (const link of document.querySelectorAll<HTMLAnchorElement>("#menu a[data-view]")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  // `#questions-card`は、ブラウザがその場所まで送る
  if (previous !== view && location.hash !== "#questions-card") scrollTo(0, 0);
  closeMenu();
  renderAlert();
  // 開くたびに読み直す
  if (view === "players" && previous !== view) {
    players.refresh();
    if (state) players.update(state);
  }
}

/** 別の大会を開くときは、進行の画面から始める */
const resetView = () => {
  history.replaceState(null, "", location.pathname + location.search);
  showView();
};

// ---- 開く・ログイン ----

/** 開いている大会のキーが通らなくなった（変えられた、など） */
function rejectKey() {
  // 大会を切り替えた後に届いた返事では、保存したキーを消さない
  if (!eventId) return;
  store.rejectKeyFor(eventId);
  showLogin("アクセスキーが違います");
}

/**
 * スクリーンの小窓。大会を開いていて、折りたたんでいない間だけ読み込む。
 * `src`の差し替えは「戻る」の履歴を増やすので、iframeごと入れ替える。
 */
function showPreview() {
  const open = !!connection && !element("preview").classList.contains("closed");
  const frames = [
    ["preview-frame", "1", "スクリーンのプレビュー"],
    ["next-frame", "next", "次の画面のプレビュー"],
  ] as const;
  for (const [id, kind, title] of frames) {
    const box = element(id);
    const url = open ? `/screen/?event=${eventId}&preview=${kind}` : null;
    if ((box.querySelector("iframe")?.getAttribute("src") ?? null) === url) continue;
    box.replaceChildren();
    if (!url) continue;
    const frame = node("iframe");
    frame.src = url;
    frame.title = title;
    frame.tabIndex = -1;
    // 読み込む前に送った内容は届かないので、読み込めたら送り直す
    if (kind === "next") frame.addEventListener("load", postNext);
    box.append(frame);
  }
}

function showLogin(message = "") {
  connection?.close();
  connection = null;
  sound.disable();
  showPreview();
  element("app-view").hidden = true;
  element("login-view").hidden = false;
  element("login-error").textContent = message;
  // 作った直後の小窓は、アクセスキーを一度しか出せないので閉じない
  for (const id of ["dialog", "key-dialog", "next-dialog"]) {
    const dialog = element<HTMLDialogElement>(id);
    if (dialog.open) dialog.close();
  }

  const form = element<HTMLFormElement>("login-form");
  const input = form.elements.namedItem("event") as HTMLInputElement;
  // URLやこの画面で大会が決まっているときだけ入れる
  input.value = eventId;
  element("recent").replaceChildren(
    ...store.recent().map((id) => {
      const button = node("button", "chip", id);
      button.type = "button";
      button.addEventListener("click", () => (input.value = id));
      return button;
    }),
  );
}

function open(id: string) {
  connection?.close();
  sound.disable();
  sound.update(null);
  eventId = id;
  state = null;
  soundLoading = false;
  renderSoundButton("");
  shownList = "";
  shownRanking = "";
  shownTie = "";
  browsing = null;
  picked = null;
  planned = null;
  nextState = null;
  cutForm = null;
  players.reset();
  // 参加者の画面のまま別の大会を開いたときも、`showView`が読み直すようにする
  view = "live";
  // `#`は残す（設定の入力ページから、開く画面を指定して戻るため）
  history.replaceState(null, "", `?event=${id}${location.hash}`);

  element("login-view").hidden = true;
  element("app-view").hidden = false;
  element("title").textContent = "接続中…";
  element("menu-event-id").textContent = id;
  for (const button of document.querySelectorAll(".chip.switch")) {
    button.textContent = `大会ID: ${id} ▾`;
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>(".screen-link")) {
    link.href = `/screen/?event=${id}`;
  }
  element<HTMLAnchorElement>("poster-button").href = `/admin/poster?event=${id}`;
  // 届くまでは、前の大会の内容と操作を残さない
  for (const button of document.querySelectorAll<HTMLButtonElement>("#app-view button[data-command], #main-action, #skip-action, #next-open, #next-more")) {
    button.disabled = true;
  }
  for (const part of ["question", "number", "phase", "note", "connections", "participants"]) {
    element(part).textContent = "";
  }
  for (const part of ["choices", "questions", "teams", "individuals", "guesses"]) {
    element(part).replaceChildren();
  }
  element("stats").hidden = true;
  element("setup").hidden = true;
  for (const part of ["pager", "peek-bar", "peek-live"]) element(part).hidden = true;
  element("question-card").classList.remove("peek");
  for (const text of document.querySelectorAll(".admin-url")) {
    text.textContent = adminPageUrl(location.origin, id);
  }
  resetCopyButtons();
  const editorLinks = {
    "setup-edit": editorUrl(id),
    "menu-questions": `${editorUrl(id)}&part=questions`,
    "edit-basic": `${editorUrl(id)}&part=settings`,
  };
  for (const [link, href] of Object.entries(editorLinks)) {
    element<HTMLAnchorElement>(link).href = href;
  }
  element<HTMLFormElement>("access-form").reset();
  element("key-card").hidden = true;
  element("ended-link").hidden = true;
  element("tie").hidden = true;
  element("cut").hidden = true;
  element("guesses-table").hidden = true;

  connection = connect({
    eventId: id,
    role: "admin",
    baseUrl: location.origin,
    // 同じブラウザで参加者として答え残した回答を、司会の接続から送らないようにする
    storage: null,
    adminKey: () => store.keyFor(id),
    onUnauthorized: rejectKey,
    onNotFound: () => {
      store.clearLastOpened();
      showLogin("その大会IDはありません");
    },
    onStatus: (status) => {
      const chip = element("status");
      chip.dataset.state = status;
      chip.textContent = status === "open" ? "● つながっています" : "再接続中…";
      chip.className = `chip ${status === "open" ? "ok" : "warn"}`;
    },
    onState: (next) => {
      const previous = state;
      state = next as AdminState;
      receivedAt = Date.now();
      // 別の端末の司会が出題したときも、出題中の問題を見せる
      const round = asking(state)?.round;
      if (round !== undefined && previous && round !== asking(previous)?.round) browsing = null;
      // 無いIDが「最近使った大会ID」に残らないように、開けてから覚える
      if (!previous) {
        store.remember(id);
        store.setLastOpened(id);
      }
      sound.update(state);
      renderSoundButton();
      if (state.accessPass) store.saveKeyFor(id, state.accessPass);
      if (
        previous &&
        (previous.phase !== state.phase ||
          asking(previous)?.round !== asking(state)?.round ||
          // 「正解を出す」の後も、同じボタンが「次の問題を開始」に替わる
          awaitingHighlight(previous) !== awaitingHighlight(state) ||
          // 順番選択の途中の段階でも、同じボタンのラベルが次の段階に替わる
          previous.reveal?.shown !== state.reveal?.shown ||
          // 「脱落を発表」の後も、同じボタンが次の操作に替わる
          previous.lastCut?.section !== state.lastCut?.section ||
          // 問題だけを出した後は、同じボタンが「スタート」に替わる（`phase`も`round`も変わらない）
          previous.standby?.number !== state.standby?.number ||
          // 操作説明を映した後も同じ
          !!previous.intro !== !!state.intro)
      ) {
        // 進行が進んだら（別の端末の操作を含む）、選んでおいた映すものは忘れる
        planned = null;
        lockOps();
      }
      render();
    },
  });
  showView();
  showPreview();
}

const loginForm = element<HTMLFormElement>("login-form");
const field = (name: string) => String(new FormData(loginForm).get(name));

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = field("event").trim();
  // 保存したキーでは代用しない。省けるのは、大会IDの付いたURLで開くときだけ
  const key = field("access").trim();
  const error = element("login-error");
  error.textContent = key ? "" : "アクセスキーを入力してください";
  if (!key) return;
  try {
    const response = await fetch(`/api/events/${id}/state?role=admin`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (response.status === 401) {
      // 打ち間違いのことがあるので、保存したキーは消さない
      error.textContent = "アクセスキーが違います";
      return;
    }
    if (!response.ok) {
      error.textContent =
        response.status === 404
          ? "その大会IDはありません"
          : ((await response.json()) as { error: string }).error;
      return;
    }
    const opened = (await response.json()) as AdminState;
    if (opened.canSetAccessKey) {
      // 管理者キーで入れた。どの大会でも使えるように覚える（大会ごとのキーより先に使わせる）
      store.saveKey(key);
      store.saveKeyFor(id, key);
    } else {
      // アクセスキーで入れたら、キーではなく通行証を覚える
      store.saveKeyFor(id, opened.accessPass ?? key);
    }
    store.remember(id);
    loginForm.reset();
    open(id);
  } catch {
    // キーに半角で表せない文字があると、送る前に失敗する
    error.textContent = "開けませんでした。通信とキーを確かめてください";
  }
});

// 大会を作る。キーは要らず、大会IDとアクセスキーはサーバーが決める。
// 保存した管理者キーがあれば送る（作成の回数の制限を受けない）
async function createEvent(): Promise<void> {
  const button = element<HTMLButtonElement>("create");
  const error = element("login-error");
  error.textContent = "";
  // 二度押しで大会が2つできないようにする
  button.disabled = true;
  try {
    const adminKey = store.key();
    const response = await fetch("/api/events", {
      method: "POST",
      headers: adminKey ? { Authorization: `Bearer ${adminKey}` } : {},
    });
    const result = (await response.json()) as CreateEventResult;
    if (!result.ok) {
      error.textContent = result.error;
      return;
    }
    // 小窓の間に再読み込みしても大会に入れるように、見せる前に覚える。
    // 管理者キーで作れたら管理者キーで開く（管理者キーだけの機能を使えるように）
    store.saveKeyFor(result.eventId, result.admin && adminKey ? adminKey : result.accessKey);
    store.remember(result.eventId);
    store.setLastOpened(result.eventId);
    pendingCreated.save(result.eventId, result.accessKey);
    showCreated(result.eventId, result.accessKey);
  } catch {
    error.textContent = "作成できませんでした。通信を確かめてください";
  } finally {
    button.disabled = false;
  }
}

element<HTMLButtonElement>("create").addEventListener("click", () => void createEvent());

// ---- 作った直後の小窓 ----

const createdDialog = element<HTMLDialogElement>("created-dialog");
const createdSaved = element<HTMLInputElement>("created-saved");
let createdId = "";

function showCreated(id: string, accessKey: string) {
  createdId = id;
  element("created-id").textContent = id;
  element("created-key").textContent = accessKey;
  element("created-admin-url").textContent = adminPageUrl(location.origin, id);
  element("created-join-url").textContent = joinUrl(location.origin, id, null);
  createdSaved.checked = false;
  element<HTMLButtonElement>("created-open").disabled = true;
  createdDialog.returnValue = "";
  createdDialog.showModal();
}

/** コピーできなければ、`target`を選択した状態にして手でコピーしてもらう */
async function copyText(button: HTMLElement, text: string, target: Element, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "コピー済み ✓";
    setTimeout(() => (button.textContent = label), 3000);
  } catch {
    getSelection()?.selectAllChildren(target);
    toast("コピーできませんでした。選択された部分を手でコピーしてください", true);
  }
}

for (const button of createdDialog.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  button.addEventListener("click", () => {
    const target = element(button.dataset.copy!);
    void copyText(button, target.textContent!, target, "コピー");
  });
}
element("created-copy-all").addEventListener("click", (event) => {
  const list = createdDialog.querySelector(".created-list")!;
  const text = [...list.querySelectorAll("div")]
    .map((row) => `${row.querySelector("dt")!.firstChild!.textContent}: ${row.querySelector("dd")!.textContent}`)
    .join("\n");
  void copyText(event.currentTarget as HTMLElement, text, list, "4つをまとめてコピー");
});
createdSaved.addEventListener("change", () => {
  element<HTMLButtonElement>("created-open").disabled = !createdSaved.checked;
});
// Escでは閉じない。閉じられても、「司会用画面へ進む」以外なら出し直す
createdDialog.addEventListener("cancel", (event) => event.preventDefault());
createdDialog.addEventListener("close", () => {
  if (createdDialog.returnValue !== "ok") {
    createdDialog.showModal();
    return;
  }
  pendingCreated.clear();
  loginForm.reset();
  resetView();
  open(createdId);
});

// ---- アクセスキー ----

async function setAccessKey(accessKey: string): Promise<boolean> {
  try {
    const response = await api("access-key", {
      method: "PUT",
      body: JSON.stringify({ accessKey } satisfies AccessKeyRequest),
    });
    const result = (await response.json()) as ApiResult;
    toast(result.ok ? "アクセスキーを決めました" : result.error, !result.ok);
    connection?.refresh();
    return result.ok;
  } catch {
    toast("通信できませんでした。もう一度お試しください", true);
    return false;
  }
}

element<HTMLFormElement>("access-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const target = eventId;
  if (!(await setAccessKey(String(new FormData(form).get("accessKey"))))) return;
  form.reset();
  // 新規作成の流れ。キーを決めたら、続けて設定の入力へ進む
  if (target === eventId && state && !state.configured) location.assign(editorUrl(target));
});

const keyDialog = element<HTMLDialogElement>("key-dialog");
element("change-key").addEventListener("click", () => {
  keyDialog.querySelector("form")!.reset();
  const title = element("change-key").textContent;
  element("key-title").textContent = title;
  element("key-ok").textContent = title === "アクセスキーを変える" ? "キーを変える" : "キーを決める";
  keyDialog.returnValue = "";
  keyDialog.showModal();
});
element("key-cancel").addEventListener("click", () => keyDialog.close());
keyDialog.addEventListener("close", () => {
  if (keyDialog.returnValue !== "ok") return;
  void setAccessKey(String(new FormData(keyDialog.querySelector("form")!).get("accessKey")));
});

for (const button of document.querySelectorAll(".switch")) {
  button.addEventListener("click", () => {
    // URLの大会IDも消す。残すと、再読み込みでキーを入れずに戻る
    history.replaceState(null, "", location.pathname);
    // 大会IDの無いURLで開き直しても、キーを入れずに戻らないようにする
    store.clearLastOpened();
    showView();
    eventId = "";
    showLogin();
  });
}
addEventListener("hashchange", showView);
element("prev-question").addEventListener("click", () => void browse(-1));
element("next-question").addEventListener("click", () => void browse(1));
element("peek-back").addEventListener("click", () => {
  browsing = null;
  render();
});
document.addEventListener("keydown", (event) => {
  const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null;
  if (step === null || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!connection || view !== "live" || document.querySelector("dialog[open]")) return;
  // 文字を打っている欄とメニューでは、矢印キーをそのまま使う
  if ((event.target as Element).closest("input, textarea, select, #menu")) return;
  if (browse(step)) event.preventDefault();
});
element("preview-toggle").addEventListener("click", () => {
  const closed = element("preview").classList.toggle("closed");
  element("preview-toggle").setAttribute("aria-expanded", String(!closed));
  showPreview();
});
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-cut-type]")) {
  button.addEventListener("click", () =>
    setCutForm((form) => withCutType(form, button.dataset.cutType as CutRule["type"])),
  );
}
for (const [id, step] of [["cut-minus", -1], ["cut-plus", 1]] as const) {
  element(id).addEventListener("click", () => {
    const candidate = state?.cutting;
    if (candidate) setCutForm((form) => stepCut(form, candidate, step));
  });
}
element("cut-open").addEventListener("click", () => {
  lockOps();
  setCutForm((form) => ({ ...form, open: true }));
});
element("cut-skip").addEventListener("click", () => {
  // 同じ場所の大きなボタンが「次の問題を確認」に替わる
  lockOps();
  setCutForm((form) => ({ ...form, open: false }));
});
element("cut-show").addEventListener("click", () => void send({ type: "showCut" }));
element("cut-undo").addEventListener("click", () => {
  if (state?.lastCut) void send({ type: "uncut", section: state.lastCut.section });
});
element("main-action").addEventListener("click", () => {
  const cutting = state && cuttingAction(state);
  if (cutting) {
    if (!cutting.disabled) void send(cutting.command);
    return;
  }
  const action = state && (plannedAction(state, planned) ?? mainAction(state, picked));
  if (action) void send(action.command);
});
element("skip-action").addEventListener("click", () => {
  if (planned !== null) return plan(null);
  const action = state && skipAction(state, picked);
  if (action) void send(action.command);
});
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-command]")) {
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-pressed") === "true") return;
    void send({ type: button.dataset.command } as AdminCommand);
  });
}
const nextDialog = element<HTMLDialogElement>("next-dialog");
for (const id of ["next-open", "next-more"]) {
  element(id).addEventListener("click", () => {
    if (!nextDialog.open) nextDialog.showModal();
  });
}
// 外側の暗い部分を押しても閉じる
nextDialog.addEventListener("click", (event) => {
  if (event.target === nextDialog) nextDialog.close();
});
for (const button of nextDialog.querySelectorAll<HTMLButtonElement>("button[data-next]")) {
  button.addEventListener("click", () => plan(button.dataset.next as ScreenChoice));
}
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-export]")) {
  button.addEventListener("click", () => void download(button.dataset.export as ExportKind));
}
element("delete").addEventListener("click", () => void deleteEvent());
element("sound-button").addEventListener("click", () => openSoundPanel(element("sound-panel").hidden));
element("sound-toggle").addEventListener("click", () => void toggleSound());
// 小窓は外側を押すか、Escで閉じる
document.addEventListener("pointerdown", (event) => {
  if (!element("sound-panel").hidden && !element("sound-panel").closest(".sound-wrap")!.contains(event.target as Node)) {
    openSoundPanel(false);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || element("sound-panel").hidden) return;
  openSoundPanel(false);
  element("sound-button").focus();
});
for (const button of document.querySelectorAll(".copy-url")) {
  button.addEventListener("click", () => void copyAdminUrl(button));
}
for (const id of ["load-config", "setup-load"]) {
  element(id).addEventListener("click", () => element("config-file").click());
}
element<HTMLInputElement>("config-file").addEventListener("change", (event) => {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  if (file) void loadConfig(file);
  // 同じファイルを直して選び直せるようにする
  input.value = "";
});

setInterval(() => {
  if (state) renderTimers();
}, 250);
addEventListener("online", () => connection?.wake());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") connection?.wake();
});

const query = new URLSearchParams(location.search);
// 他の画面の「大会を切り替える」「司会用画面の最初へ」は`?switch`で来る。直前の大会へ戻さない
if (query.has("switch")) {
  store.clearLastOpened();
  history.replaceState(null, "", location.pathname);
}
const requested = query.get("event");
// ホーム画面のアイコン（PWA）は大会IDの無い`/admin/`で開くので、最後に開いていた大会へ戻す
const lastOpened = requested ? null : store.lastOpened();
const created = pendingCreated.read();
if (created) {
  // 小窓の間に再読み込みされた。アクセスキーを控えてもらうまでは、大会を開かない
  showLogin();
  showCreated(created.eventId, created.accessKey);
} else if (requested && /^[a-z0-9][a-z0-9-]{0,31}$/.test(requested) && store.keyFor(requested) !== null) open(requested);
else if (lastOpened) open(lastOpened);
else {
  eventId = requested ?? "";
  showLogin();
}
