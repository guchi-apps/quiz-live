/** 大会の設定の入力ページ（`/admin/config?event=<大会ID>`）の描画と保存。 */
import { parseConfig, TIEBREAK_SECONDS, type EventConfig, type EventMode, type TeamJoin, type TeamScoring } from "../../shared/config.js";
import type { AdminState, ApiResult, ConfigResponse, ImageUploadResult } from "../../shared/protocol.js";
import { choiceSymbols } from "../common/choices.js";
import { connect, type KeyValueStore } from "../common/connection.js";
import { imageUrl, picture } from "../common/picture.js";
import { compressImage } from "./compress.js";
import {
  addChoice,
  draftOf,
  draftStatus,
  fieldErrors,
  newQuestion,
  newTeam,
  newTiebreakQuestion,
  readDraft,
  removeChoice,
  savedText,
  setImage,
  toInput,
  writeDraft,
  type Draft,
  type DraftQuestion,
  type FieldError,
} from "./editor-model.js";
import { adminStore, liveAlert } from "./model.js";
import { setupMenu } from "./nav.js";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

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

const storage = localStore();
const store = adminStore(storage);
const eventId = new URLSearchParams(location.search).get("event") ?? "";
const adminUrl = `/admin/?event=${eventId}`;

let draft: Draft;
/** 保存済みの設定。取得できていなければ`null` */
let saved: EventConfig | null = null;
/** 下書きの元にした保存済みの設定 */
let base = savedText(null);
/** 保存済みと同じ内容の下書き。これと違えば未保存 */
let clean = "";
/** この端末に下書きを書けているか */
let kept = true;
let errors: FieldError[] = [];
/** 一度「保存する」を押したら、直すたびに誤りを更新する */
let checking = false;
let saving = false;
let justSaved = false;
/** 開いている問題。並べ替えても開いたままになるように、中身そのもので覚える */
const opened = new Set<DraftQuestion>();
let detailsOpen = false;
/** 画像を送っている選択肢の番号（0始まり）。問題は並べ替えられるので、中身そのもので覚える */
const uploading = new Map<DraftQuestion, Set<number>>();

const dirty = () => JSON.stringify(draft) !== clean;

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

function ask(title: string, body: string, ok: string): Promise<boolean> {
  const dialog = element<HTMLDialogElement>("dialog");
  if (dialog.open) return Promise.resolve(false);
  element("dialog-title").textContent = title;
  element("dialog-body").textContent = body;
  element("dialog-ok").textContent = ok;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
  });
}

function button(label: string, className: string, onClick: () => void, id = "") {
  const created = node("button", className, label);
  created.type = "button";
  if (id) created.id = id;
  created.addEventListener("click", onClick);
  return created;
}

/** 画面の上の知らせ。`key`が同じものは置き換える */
function banner(key: string, kind: "info" | "failed" | null, ...children: (Node | string)[]) {
  element("banners").querySelector(`[data-key="${key}"]`)?.remove();
  if (!kind) return;
  const box = node("div", `banner ${kind}`, ...children);
  box.dataset.key = key;
  element("banners").append(box);
}

const link = (text: string, href: string) => {
  const created = node("a", "", text);
  created.href = href;
  return created;
};

// ---- 下書きと状態 ----

function showStatus() {
  element("save-status").textContent = saving
    ? "保存しています…"
    : dirty()
      ? kept
        ? "● 未保存（入力はこの端末に残ります）"
        : "● 未保存（この端末には残せません。画面を閉じる前に保存してください）"
      : justSaved
        ? "✓ 保存しました"
        : saved
          ? "保存済みの内容です"
          : "まだ保存していません";
  element<HTMLButtonElement>("save").disabled = saving;
}

function persist() {
  kept = writeDraft(storage, eventId, dirty() ? { base, draft } : null);
  showStatus();
}

/** 入力のたびに呼ぶ。欄は作り直さない（変換中の文字や入力の位置が失われないように） */
function changed() {
  justSaved = false;
  persist();
  if (checking) {
    check();
    showErrors();
  }
  showTitles();
}

/** 項目の追加・削除・並べ替えなど、欄の作り直しが要る変更 */
function restructured(focus?: string) {
  render();
  changed();
  if (focus) element(focus)?.focus();
}

// ---- 入力欄 ----

function control<T extends HTMLInputElement | HTMLTextAreaElement>(
  input: T,
  id: string,
  value: string,
  set: (value: string) => void,
): T {
  input.id = id;
  input.value = value;
  input.autocomplete = "off";
  input.addEventListener("input", () => {
    set(input.value);
    changed();
  });
  return input;
}

function textInput(id: string, value: string, set: (value: string) => void, placeholder = "", maxLength = 0) {
  const input = control(node("input"), id, value, set);
  input.placeholder = placeholder;
  if (maxLength) input.maxLength = maxLength;
  return input;
}

function numberInput(id: string, value: string, set: (value: string) => void, placeholder = "") {
  const input = textInput(id, value, set, placeholder);
  input.inputMode = "numeric";
  return input;
}

function textArea(id: string, value: string, set: (value: string) => void, placeholder = "") {
  const area = control(node("textarea"), id, value, set);
  area.placeholder = placeholder;
  area.maxLength = 500;
  area.rows = 2;
  return area;
}

/** 見出し付きの欄。`path`は誤りを出す場所 */
function field(path: string, label: string, input: HTMLElement) {
  const box = node("label", "field", node("span", "", label), input);
  box.dataset.path = path;
  return box;
}

/** 二者択一などの切り替え */
function segment<T extends string>(name: string, label: string, options: [T, string][], value: T, set: (value: T) => void) {
  return node(
    "fieldset",
    "field",
    node("legend", "", label),
    node(
      "div",
      "seg",
      ...options.map(([key, text]) => {
        const radio = node("input");
        radio.type = "radio";
        radio.name = name;
        radio.id = `${name}-${key}`;
        radio.checked = key === value;
        radio.addEventListener("change", () => {
          set(key);
          restructured(radio.id);
        });
        return node("label", "", radio, node("span", "", text));
      }),
    ),
  );
}

/** ▲▼と削除。並べ替えた後も、同じ項目の同じボタンに入力の位置を残す */
function moveButtons<T>(list: T[], index: number, prefix: string, name: string) {
  const move = (to: number, direction: string) => {
    [list[index], list[to]] = [list[to]!, list[index]!];
    restructured(`${prefix}-${to}-${direction}`);
  };
  const up = button("▲", "mini", () => move(index - 1, "up"), `${prefix}-${index}-up`);
  const down = button("▼", "mini", () => move(index + 1, "down"), `${prefix}-${index}-down`);
  up.disabled = index === 0;
  down.disabled = index === list.length - 1;
  up.setAttribute("aria-label", `${name}を上へ`);
  down.setAttribute("aria-label", `${name}を下へ`);
  return [up, down];
}

// ---- 表示 ----

function section(id: string, heading: string, ...children: Node[]) {
  const box = node("section", "card", node("h2", "", heading), ...children);
  box.id = id;
  return box;
}

function basicSection() {
  return section(
    "basic",
    "基本",
    field("title", "大会名", textInput("title", draft.title, (value) => (draft.title = value), "例: 秋のクイズ大会", 100)),
    segment<EventMode>("mode", "戦い方", [["individual", "個人戦"], ["team", "チーム戦"]], draft.mode, (mode) => {
      draft.mode = mode;
      while (mode === "team" && draft.teams.length < 2) draft.teams.push(newTeam(draft.teams));
    }),
    ...(draft.mode === "team"
      ? [
          withHint(
            segment<TeamJoin>(
              "teamJoin",
              "チーム戦の参加方法",
              [["url", "チームごとのQRコード"], ["select", "共通のQRコードでチームを選ぶ"]],
              draft.teamJoin ?? "url",
              (value) => (draft.teamJoin = value),
            ),
            (draft.teamJoin ?? "url") === "select"
              ? "参加者が登録するときにチームを選びます。チームごとのQRコード（ポスター）もそのまま使えます。"
              : "チームごとに別のQRコードを読み取って参加します。",
          ),
        ]
      : []),
    withHint(
      segment<"yes" | "no">(
        "screenQr",
        "スクリーンのQRコード",
        [["yes", "出す"], ["no", "出さない"]],
        draft.screenQr === false ? "no" : "yes",
        (value) => (draft.screenQr = value === "yes"),
      ),
      draft.screenQr === false
        ? "待機中のスクリーンにQRコードとURLを映しません。QRポスターを印刷して配ってください。"
        : "待機中のスクリーンに参加用のQRコードとURLを映します。",
    ),
  );
}

/** 入力欄の下に説明を添える */
function withHint(box: HTMLElement, text: string) {
  box.append(node("p", "hint", text));
  return box;
}

async function removeTeam(index: number) {
  const team = draft.teams[index]!;
  const printed = saved?.teams.some((item) => item.code === team.code);
  if (
    printed &&
    !(await ask("チームを削除", `「${team.name || `${index + 1}行目のチーム`}」のQRコード（参加URL）は使えなくなります。印刷したポスターは作り直してください。`, "削除する"))
  ) {
    return;
  }
  draft.teams.splice(draft.teams.indexOf(team), 1);
  restructured("add-team");
}

function teamSection() {
  const list = node(
    "div",
    "",
    ...draft.teams.map((team, index) => {
      const path = `teams[${index + 1}]`;
      // 自動で入る名前の番号と行の位置はずれることがあるので、行の位置だと分かる呼び方にする
      const place = `${index + 1}行目のチーム`;
      const color = control(node("input"), `team-${index}-color`, "", (value) => (team.color = value));
      color.type = "color";
      color.value = team.color.toLowerCase();
      color.setAttribute("aria-label", `${place}の色`);
      const name = textInput(`team-${index}-name`, team.name, (value) => (team.name = value), "チーム名", 40);
      name.setAttribute("aria-label", `${place}の名前`);
      // 消すのは入力した文字だけ。欄が空の間はCSSで隠す
      const clear = button("", "clear", () => {
        name.value = team.name = "";
        changed();
        name.focus();
      });
      clear.append(node("span", "", "×"));
      clear.setAttribute("aria-label", `${place}の名前を消す`);
      const row = node(
        "div",
        "team-row",
        color,
        node("span", "team-name", name, clear),
        button("削除", "mini del", () => void removeTeam(index)),
      );
      row.dataset.path = `${path}.name`;
      return row;
    }),
  );
  list.dataset.path = "teams";
  const add = button("＋ チームを追加", "btn add", () => {
    draft.teams.push(newTeam(draft.teams));
    restructured(`team-${draft.teams.length - 1}-name`);
  }, "add-team");
  add.disabled = draft.teams.length >= 50;
  return section(
    "teams",
    "チーム",
    list,
    add,
    node("p", "hint", "参加URL用のチームコードは自動で決まり、名前や色を直しても変わりません。"),
  );
}

const questionTitle = (question: { q: string }) => question.q.trim() || "（問題文が未入力）";

async function removeQuestion<T extends { q: string }>(list: T[], item: T, name: string, focus: string) {
  if (item.q.trim() && !(await ask(`${name}を削除`, item.q, "削除する"))) return;
  list.splice(list.indexOf(item), 1);
  restructured(focus);
}

/** 画像を縮小して送り、IDを下書きに入れる */
async function uploadImage(question: DraftQuestion, at: number, file: File) {
  const sending = uploading.get(question) ?? new Set<number>();
  uploading.set(question, sending.add(at));
  refreshImages(question);
  try {
    let image: Blob;
    try {
      image = await compressImage(file);
    } catch {
      toast("この画像は読み込めません。JPEGかPNGの画像を選んでください", true);
      return;
    }
    const response = await api("images", { method: "POST", body: image });
    const result = (await response.json()) as ImageUploadResult;
    if (!result.ok) {
      toast(result.error, true);
      return;
    }
    setImage(question, at, result.id);
  } catch (error) {
    toast(error instanceof Refused ? error.message : "画像を送れませんでした。もう一度選んでください", true);
  } finally {
    sending.delete(at);
    if (sending.size === 0) uploading.delete(question);
    refreshImages(question);
    changed();
  }
}

/** ファイルを選ぶ操作。見た目はラベルで作る */
function filePicker(id: string, label: string, className: string, name: string, pick: (file: File) => void) {
  const input = node("input");
  input.type = "file";
  input.accept = "image/*";
  input.id = id;
  input.setAttribute("aria-label", name);
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) pick(file);
  });
  return node("label", `file ${className}`, input, node("span", "", label));
}

/** 画像の枠。送っている間は、その旨を出す */
function imageSlot(question: DraftQuestion, index: number, at: number) {
  const id = question.images?.[at];
  const sending = uploading.get(question)?.has(at);
  const slot = node("div", "slot");
  slot.dataset.slot = String(at);
  if (sending) slot.append(node("span", "empty", "送信中…"));
  else if (id) slot.append(picture(imageUrl(eventId, id), `選択肢${at + 1}の画像`));
  else {
    slot.append(
      filePicker(`q-${index}-image-${at}`, "＋ 画像", "empty", `選択肢${at + 1}の画像を追加`, (file) =>
        void uploadImage(question, at, file),
      ),
    );
  }
  return slot;
}

/** 画像がある選択肢の、差し替えと取り外し */
function imageActions(question: DraftQuestion, index: number, at: number) {
  const box = node("div", "image-actions");
  box.dataset.actions = String(at);
  if (!question.images?.[at] || uploading.get(question)?.has(at)) return box;
  box.append(
    filePicker(`q-${index}-image-${at}`, "差し替え", "mini", `選択肢${at + 1}の画像を差し替え`, (file) =>
      void uploadImage(question, at, file),
    ),
    button("画像を外す", "mini del", () => {
      setImage(question, at, null);
      refreshImages(question);
      changed();
      element(`q-${index}-image-${at}`)?.focus();
    }),
  );
  return box;
}

/**
 * 画像の欄だけを描き直す。欄全体を作り直すと、送っている間に入力している文字が失われる。
 */
function refreshImages(question: DraftQuestion) {
  const index = draft.questions.indexOf(question);
  const card = element(`question-${index}`);
  if (index < 0 || !card) return;
  const { symbols } = choiceSymbols(question.choices, question.images);
  card.querySelectorAll(".choice-row").forEach((row, at) => {
    row.querySelector(".mark")!.textContent = symbols[at] ?? String(at + 1);
    row.querySelector("[data-slot]")!.replaceWith(imageSlot(question, index, at));
    row.querySelector("[data-actions]")!.replaceWith(imageActions(question, index, at));
    // 送っている間に選択肢を詰めると、画像が別の選択肢に付く
    row.querySelector<HTMLButtonElement>(".remove")!.disabled =
      question.choices.length <= 2 || uploading.has(question);
  });
}

function choiceRows(question: DraftQuestion, index: number) {
  const path = `questions[${index + 1}]`;
  const { symbols } = choiceSymbols(question.choices, question.images);
  const rows = question.choices.map((choice, at) => {
    const input = textInput(`q-${index}-choice-${at}`, choice, (value) => (question.choices[at] = value), "", 100);
    input.setAttribute("aria-label", `選択肢${at + 1}`);
    const radio = node("input");
    radio.type = "radio";
    radio.name = `answer-${index}`;
    radio.id = `q-${index}-answer-${at}`;
    radio.checked = question.answer === at + 1;
    radio.addEventListener("change", () => {
      question.answer = at + 1;
      restructured(radio.id);
    });
    const remove = button("×", "mini del remove", () => {
      removeChoice(question, at);
      restructured(`q-${index}-add-choice`);
    });
    remove.disabled = question.choices.length <= 2 || uploading.has(question);
    remove.setAttribute("aria-label", `選択肢${at + 1}を削除`);
    const row = node(
      "div",
      "choice-row",
      node("span", `mark k${at + 1}`, symbols[at] ?? String(at + 1)),
      imageSlot(question, index, at),
      node("div", "choice-input", input, imageActions(question, index, at)),
      node("div", "choice-acts", node("label", "correct-toggle", radio, node("span", "", "正解")), remove),
    );
    row.dataset.path = `${path}.choices[${at + 1}]`;
    return row;
  });
  const add = button("＋ 選択肢を追加", "mini", () => {
    addChoice(question);
    restructured(`q-${index}-choice-${question.choices.length - 1}`);
  }, `q-${index}-add-choice`);
  add.hidden = question.choices.length >= 4;
  const hint = node("p", "hint image-hint", "画像は自動で縮小します。画面では横4：縦3の枠に全体を表示します。画像があれば、文字は空欄でもかまいません。");
  const box = node("fieldset", "field", node("legend", "", "選択肢と正解"), ...rows, add, hint);
  box.dataset.path = `${path}.answer`;
  return box;
}

function questionCard(question: DraftQuestion, index: number) {
  const path = `questions[${index + 1}]`;
  const open = opened.has(question);
  const toggle = button(open ? "閉じる" : "開く", "mini", () => {
    if (open) opened.delete(question);
    else opened.add(question);
    render();
    element(`q-${index}-toggle`).focus();
  }, `q-${index}-toggle`);
  toggle.setAttribute("aria-expanded", String(open));
  const head = node(
    "div",
    "qhead",
    node("span", "qno", String(index + 1)),
    node("span", "qtitle", questionTitle(question)),
    ...moveButtons(draft.questions, index, "q", `第${index + 1}問`),
    toggle,
  );
  const card = node("div", open ? "qcard open" : "qcard", head);
  card.id = `question-${index}`;
  card.dataset.path = path;
  if (!open) return card;
  card.append(
    node(
      "div",
      "qbody",
      field(`${path}.q`, "問題文", textArea(`q-${index}-q`, question.q, (value) => (question.q = value))),
      choiceRows(question, index),
      node(
        "div",
        "field-row",
        field(`${path}.points`, "点数", numberInput(`q-${index}-points`, question.points, (value) => (question.points = value), "1")),
        field(
          `${path}.seconds`,
          "制限時間（秒）",
          numberInput(`q-${index}-seconds`, question.seconds, (value) => (question.seconds = value), `空欄は${draft.defaultSeconds || 15}秒`),
        ),
      ),
      field(`${path}.note`, "解説（任意）", textArea(`q-${index}-note`, question.note, (value) => (question.note = value), "正解発表で表示します")),
      node(
        "div",
        "right",
        button("この問題を削除", "mini del", () => void removeQuestion(draft.questions, question, `第${index + 1}問`, "add-question")),
      ),
    ),
  );
  return card;
}

function addQuestion(question: DraftQuestion) {
  draft.questions.push(question);
  opened.add(question);
  restructured(`q-${draft.questions.length - 1}-q`);
}

function questionSection() {
  const list = node("div", "", ...draft.questions.map(questionCard));
  list.dataset.path = "questions";
  const add = button("＋ 問題を追加", "btn add", () => addQuestion(newQuestion()), "add-question");
  const marks = button("＋ 〇×問題を追加", "btn add", () => addQuestion(newQuestion(["〇", "×"])));
  add.disabled = marks.disabled = draft.questions.length >= 200;
  return section("questions", `問題（${draft.questions.length}問）`, list, node("div", "pair", add, marks));
}

function tiebreakSection() {
  const list = node(
    "div",
    "",
    ...draft.tiebreakQuestions.map((question, index) => {
      const path = `tiebreakQuestions[${index + 1}]`;
      const card = node(
        "div",
        "qcard open",
        node(
          "div",
          "qhead",
          node("span", "qno", String(index + 1)),
          node("span", "qtitle", questionTitle(question)),
          ...moveButtons(draft.tiebreakQuestions, index, "t", `同点決勝${index + 1}`),
          button("削除", "mini del", () => void removeQuestion(draft.tiebreakQuestions, question, `同点決勝${index + 1}`, "add-tiebreak")),
        ),
        node(
          "div",
          "qbody",
          field(`${path}.q`, "問題文", textArea(`t-${index}-q`, question.q, (value) => (question.q = value), "例: 東京タワーの高さは何m？")),
          node(
            "div",
            "field-row",
            field(`${path}.answer`, "正解の数値", textInput(`t-${index}-answer`, question.answer, (value) => (question.answer = value))),
            field(`${path}.unit`, "単位（任意）", textInput(`t-${index}-unit`, question.unit, (value) => (question.unit = value), "", 20)),
            field(
              `${path}.seconds`,
              "制限時間（秒）",
              numberInput(`t-${index}-seconds`, question.seconds, (value) => (question.seconds = value), `空欄は${TIEBREAK_SECONDS}秒`),
            ),
          ),
        ),
      );
      card.id = `tiebreak-${index}`;
      card.dataset.path = path;
      return card;
    }),
  );
  list.dataset.path = "tiebreakQuestions";
  const add = button("＋ 数値の問題を追加", "btn add", () => {
    draft.tiebreakQuestions.push(newTiebreakQuestion());
    restructured(`t-${draft.tiebreakQuestions.length - 1}-q`);
  }, "add-tiebreak");
  add.disabled = draft.tiebreakQuestions.length >= 20;
  return section(
    "tiebreaks",
    "同点決勝の問題（数値の予想）",
    node("p", "hint", "同点になった人だけが数値を予想し、正解に近い順に順位を決めます。無くても大会はできます。"),
    list,
    add,
  );
}

function detailSection() {
  const number = (key: "defaultSeconds" | "graceSeconds" | "rankingSize" | "revealDelaySeconds", label: string, fallback: string) =>
    field(key, label, numberInput(key, draft[key], (value) => (draft[key] = value), fallback));
  const body = node(
    "details",
    "",
    node("summary", "", "詳しい設定（このままでも使えます）"),
    number("defaultSeconds", "制限時間の初期値（秒）", "15"),
    number("graceSeconds", "締め切りの猶予時間（秒）", "10"),
    segment<"no" | "yes">("change", "締め切りまでの回答の変更", [["no", "できない"], ["yes", "できる"]], draft.allowChange ? "yes" : "no", (value) => (draft.allowChange = value === "yes")),
    number("rankingSize", "ランキングの表示人数", "10"),
    number("revealDelaySeconds", "正解を強調するまでの間（秒）", "3"),
    field(
      "tiebreak.upToRank",
      "同点決勝を行う順位（0は行わない）",
      numberInput("tiebreakRank", draft.tiebreakRank, (value) => (draft.tiebreakRank = value), "3"),
    ),
  );
  if (draft.mode === "team") {
    body.append(
      segment<TeamScoring>("scoring", "チームの得点", [["average", "平均"], ["sum", "合計"]], draft.teamScoring, (value) => (draft.teamScoring = value)),
    );
  }
  body.open = detailsOpen;
  body.addEventListener("toggle", () => (detailsOpen = body.open));
  const box = node("section", "card", body);
  box.id = "details";
  return box;
}

function goTo(id: string) {
  element(id).scrollIntoView({ block: "start", behavior: "smooth" });
}

function renderOutline() {
  const item = (id: string, label: string, sub = false) =>
    node("li", sub ? "sub" : "", button(label, "", () => goTo(id), `nav-${id}`));
  element("outline").replaceChildren(
    item("basic", "基本"),
    ...(draft.mode === "team" ? [item("teams", `チーム（${draft.teams.length}）`)] : []),
    item("questions", `問題（${draft.questions.length}）`),
    ...draft.questions.map((question, index) => item(`question-${index}`, `${index + 1}. ${questionTitle(question)}`, true)),
    item("tiebreaks", `同点決勝の問題（${draft.tiebreakQuestions.length}）`),
    item("details", "詳しい設定"),
  );
}

/** 入力中の問題文を、見出しと目次へ写す */
function showTitles() {
  draft.questions.forEach((question, index) => {
    const title = questionTitle(question);
    const head = element(`question-${index}`)?.querySelector(".qtitle");
    if (head) head.textContent = title;
    const nav = element(`nav-question-${index}`);
    if (nav) nav.textContent = `${index + 1}. ${title}`;
  });
  draft.tiebreakQuestions.forEach((question, index) => {
    const head = element(`tiebreak-${index}`)?.querySelector(".qtitle");
    if (head) head.textContent = questionTitle(question);
  });
}

function render() {
  element("form").replaceChildren(
    basicSection(),
    ...(draft.mode === "team" ? [teamSection()] : []),
    questionSection(),
    tiebreakSection(),
    detailSection(),
  );
  renderOutline();
  showErrors();
}

// ---- 誤り ----

function check() {
  const result = parseConfig(toInput(draft));
  errors = result.ok ? [] : fieldErrors(result.errors);
  return result;
}

const IN_DETAILS = ["defaultSeconds", "graceSeconds", "rankingSize", "revealDelaySeconds", "tiebreak.upToRank"];

/** 誤りのある欄（問題を閉じていれば、その問題の見出し）に印を付ける */
function target(path: string): HTMLElement | null {
  const form = element("form");
  for (let at = path; at; at = at.replace(/(\.\w+|\[\d+\])$|^\w+$/, "")) {
    const found = form.querySelector<HTMLElement>(`[data-path="${CSS.escape(at)}"]`);
    if (found) return found;
  }
  return null;
}

function jump(error: FieldError) {
  const number = /^questions\[(\d+)\]/.exec(error.path)?.[1];
  const question = number ? draft.questions[Number(number) - 1] : undefined;
  if (question) opened.add(question);
  if (IN_DETAILS.includes(error.path)) detailsOpen = true;
  render();
  const found = target(error.path);
  found?.scrollIntoView({ block: "center" });
  found?.querySelector<HTMLElement>("input:not([type=file]), textarea, button")?.focus({ preventScroll: true });
}

function showErrors() {
  const form = element("form");
  for (const message of form.querySelectorAll(".field-error")) message.remove();
  for (const marked of form.querySelectorAll(".bad")) marked.classList.remove("bad");
  for (const marked of element("outline").querySelectorAll(".bad")) marked.classList.remove("bad");

  for (const error of errors) {
    const found = target(error.path);
    if (found) {
      found.classList.add("bad");
      // 閉じている問題は見出しの印だけ
      if (!found.classList.contains("qcard")) found.after(node("p", "field-error", error.message));
    }
    const index = /^questions\[(\d+)\]/.exec(error.path)?.[1];
    if (index) element(`nav-question-${Number(index) - 1}`)?.classList.add("bad");
  }

  const box = element("errors");
  box.hidden = errors.length === 0;
  box.replaceChildren(
    node("b", "", `保存できません。${errors.length}か所を直してください`),
    node(
      "ul",
      "",
      ...errors.slice(0, 20).map((error) =>
        node("li", "", button(error.label, "text-link", () => jump(error)), `：${error.message}`),
      ),
    ),
  );
}

// ---- 通信と保存 ----

class Refused extends Error {}

function showRejected() {
  banner("auth", "failed", "キーが違います。入力はこの端末に残っています。", link("司会用画面で入り直す", adminUrl));
}

async function api(path: "config" | "images", init: RequestInit = {}): Promise<Response> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 15_000);
  try {
    const response = await fetch(`/api/events/${eventId}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${store.keyFor(eventId) ?? ""}` },
      signal: abort.signal,
    });
    if (response.status === 401) {
      store.rejectKeyFor(eventId);
      showRejected();
      throw new Refused("キーが違います");
    }
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchConfig(): Promise<ConfigResponse> {
  const response = await api("config");
  const result = (await response.json()) as ConfigResponse | { ok: false; error: string };
  if (!result.ok) throw new Refused(result.error);
  return result;
}

function showBlocked(reason: string | null) {
  banner("blocked", reason ? "info" : null, `今は保存できません。${reason}。入力はこの端末に残ります。`);
}

async function save() {
  if (saving) return;
  if (uploading.size > 0) {
    toast("画像を送っています。終わってから保存してください", true);
    return;
  }
  checking = true;
  const result = check();
  showErrors();
  if (!result.ok) {
    element("errors").scrollIntoView({ block: "start" });
    element("errors").focus({ preventScroll: true });
    return;
  }

  saving = true;
  showStatus();
  // 保存中に直した分は、未保存のまま残す
  const sent = JSON.stringify(draft);
  const body = JSON.stringify(toInput(draft));
  try {
    const current = await fetchConfig();
    showBlocked(current.blocked);
    if (current.blocked) {
      toast(current.blocked, true);
      return;
    }
    if (
      savedText(current.config) !== base &&
      !(await ask(
        "保存済みの設定が変わっています",
        "この入力を始めた後に、ファイルの読み込みや別の端末で設定が変わりました。この画面の内容で上書きしますか？",
        "上書きする",
      ))
    ) {
      return;
    }
    if (
      current.config?.mode === "team" &&
      result.config.mode === "individual" &&
      !(await ask("個人戦にして保存", "チームのQRコード（参加URL）は使えなくなります。印刷したポスターは作り直してください。", "保存する"))
    ) {
      return;
    }

    const response = await api("config", { method: "PUT", body });
    const reply = (await response.json()) as ApiResult;
    if (!reply.ok) {
      toast([reply.error, ...(reply.details ?? [])].join("\n"), true);
      return;
    }
    saved = result.config;
    base = savedText(saved);
    clean = sent;
    justSaved = true;
    banner("draft", null);
    banner("offline", null);
    banner("auth", null);
    banner("saved", "info", "保存しました。", link("司会用画面で出題する", adminUrl));
  } catch (error) {
    toast(error instanceof Refused ? error.message : "通信できませんでした。入力は残っています。もう一度保存してください", true);
  } finally {
    saving = false;
    persist();
  }
}

// ---- 開く ----

/** 入力している間に出題が始まっても気付けるように、進行の状態を受け取って帯を出す */
function watchLive() {
  const connection = connect({
    eventId,
    role: "admin",
    baseUrl: location.origin,
    // 同じブラウザで参加者として答え残した回答を、この接続から送らないようにする
    storage: null,
    adminKey: () => store.keyFor(eventId),
    onState: (state) => {
      const text = liveAlert(state as AdminState);
      element("live-alert").hidden = text === null;
      element("live-alert").querySelector("span")!.textContent = text ?? "";
    },
    // 保存したキーは消さない。同じキーで開いている司会用画面のタブも消すので、
    // 二重に消すと別に保存した管理キーまで失う
    onUnauthorized: () => {
      element("live-alert").hidden = true;
      showRejected();
      toast("アクセスキーが変わりました。司会用画面で入り直してください", true);
    },
  });
  addEventListener("online", () => connection.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") connection.wake();
  });
}

function showMenu() {
  setupMenu();
  const urls: Record<string, string> = {
    live: adminUrl,
    settings: `${adminUrl}#settings`,
    results: `${adminUrl}#results`,
  };
  for (const item of document.querySelectorAll<HTMLAnchorElement>("#menu a[data-view]")) {
    item.href = urls[item.dataset.view!]!;
  }
  element<HTMLAnchorElement>("screen-link").href = `/screen/?event=${eventId}`;
  element<HTMLAnchorElement>("live-alert").href = adminUrl;
}

function show(next: Draft) {
  draft = next;
  opened.clear();
  if (draft.questions.length === 1) opened.add(draft.questions[0]!);
  element("save-bar").hidden = false;
  element("outline-box").hidden = false;
  render();
  persist();
}

function restoredBanner() {
  banner(
    "draft",
    "info",
    node("b", "", "保存していない入力を復元しました"),
    " ",
    button("保存済みの内容に戻す", "text-link", async () => {
      if (!(await ask("保存済みの内容に戻す", "保存していない入力は消えます。", "戻す"))) return;
      banner("draft", null);
      checking = false;
      errors = [];
      const next = draftOf(saved);
      clean = JSON.stringify(next);
      show(next);
    }),
  );
}

async function load() {
  const stored = readDraft(storage, eventId);
  let response: ConfigResponse;
  try {
    response = await fetchConfig();
  } catch (error) {
    if (error instanceof Refused) {
      banner("load", "failed", `${error.message}。`, link("司会用画面へ", adminUrl));
    } else if (stored) {
      // 通信できなくても、下書きの続きは入力できる。保存の直前に保存済みと比べる
      base = stored.base;
      banner("offline", "info", "保存済みの内容を確かめられません。この端末に残っている入力を表示しています。");
      show(stored.draft);
    } else {
      banner("load", "failed", "読み込めませんでした。通信を確かめてください。 ", button("もう一度読み込む", "text-link", () => {
        banner("load", null);
        void load();
      }));
    }
    return;
  }

  saved = response.config;
  showBlocked(response.blocked);
  const clear = draftOf(saved);
  clean = JSON.stringify(clear);
  const status = draftStatus(stored, saved);

  if (status === "conflict") {
    // 選ぶまでは欄を出さない（入力すると下書きが上書きされるため）
    const choose = (next: Draft) => {
      base = savedText(saved);
      banner("conflict", null);
      show(next);
    };
    banner(
      "conflict",
      "info",
      node("b", "", saved ? "保存していない入力がありますが、その後に保存済みの設定が変わっています" : "保存していない入力がありますが、保存済みの設定は削除されています"),
      node(
        "div",
        "pair",
        button("この端末の入力を使う", "btn", () => choose(stored!.draft)),
        button(saved ? "保存済みの内容を使う" : "入力を消して始める", "btn blue", () => choose(clear)),
      ),
    );
    return;
  }

  base = savedText(saved);
  if (status === "restore") restoredBanner();
  show(status === "restore" ? stored!.draft : clear);
}

if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(eventId) || store.keyFor(eventId) === null) {
  location.replace(/^[a-z0-9][a-z0-9-]{0,31}$/.test(eventId) ? adminUrl : "/admin/");
} else {
  element("event-id").textContent = eventId;
  showMenu();
  watchLive();
  element("save").addEventListener("click", () => void save());
  // Enterで画面が再読み込みされないようにする
  element("form").addEventListener("submit", (event) => event.preventDefault());
  addEventListener("beforeunload", (event) => {
    if (draft && dirty() && !kept) event.preventDefault();
  });
  void load();
}
