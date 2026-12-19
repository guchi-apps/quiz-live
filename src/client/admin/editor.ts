/** 大会の設定の入力ページ（`/admin/config?event=<大会ID>`）の描画と保存。 */
import {
  parseConfig,
  DEFAULT_SECONDS,
  GRACE_SECONDS,
  SOUND_SECONDS,
  TIEBREAK_SECONDS,
  type EventConfig,
  type EventMode,
  type RevealHighlight,
  type TeamJoin,
  type TeamScoring,
  type TiebreakType,
} from "../../shared/config.js";
import type {
  AdminState,
  AiDifficulty,
  AiQuestion,
  AiQuestionsRequest,
  AiQuestionsResult,
  AiStatusResult,
  AiStyle,
  ApiResult,
  ConfigResponse,
  ImageUploadResult,
} from "../../shared/protocol.js";
import { choiceSymbols } from "../common/choices.js";
import { decodePicks, formatCode, MIN_PICK_CHOICES, pickKind, type PickKind } from "../../shared/picks.js";
import { connect, type KeyValueStore } from "../common/connection.js";
import { imageUrl, picture } from "../common/picture.js";
import { compressImage } from "./compress.js";
import {
  addChoice,
  appendAi,
  clearImages,
  draftOf,
  draftStatus,
  fieldErrors,
  hasImages,
  MAX_QUESTIONS,
  newQuestion,
  newTeam,
  newTiebreakQuestion,
  partOf,
  pathPart,
  pushOrder,
  PROGRESS_PATHS,
  readDraft,
  removeChoice,
  savedText,
  secondsChoice,
  setImage,
  setPickKind,
  toggleCorrect,
  toInput,
  writeDraft,
  type Draft,
  type DraftCut,
  type DraftQuestion,
  type DraftTiebreak,
  type EditorPart,
  type FieldError,
  type SecondsChoice,
} from "./editor-model.js";
import { adminStore, liveAlert } from "./model.js";
import { setupMenu } from "./nav.js";
import { decodeCsv, questionsFromCsv, questionsToCsv, type Questions } from "./questions-csv.js";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

/** カウントダウンの効果音が鳴る制限時間の並び */
const SOUND_LIMITS = `${SOUND_SECONDS.join("・")}秒`;
const SOUND_NOTE = `${SOUND_LIMITS}以外の制限時間では、カウントダウンの効果音は鳴りません。`;
const SECONDS_OPTIONS = SOUND_SECONDS.map((seconds): [`${typeof seconds}`, string] => [`${seconds}`, `${seconds}秒`]);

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
/** 画面に出している範囲 */
let part: EditorPart = "all";
/** モーダルで編集している問題。並べ替えても変わらないように、中身そのもので覚える */
let editing: DraftQuestion | DraftTiebreak | null = null;
/** モーダルで開いているのが、`editing`の問題ではなく、その後のセクションの区切り */
let editingCut = false;
/** 「進行の設定」を開いているか。既定は閉じる */
let progressOpen = false;
/** 説明を開いている項目 */
const helpsOpen = new Set<string>();
let detailsOpen = false;
/** 画像を送っている選択肢の番号（0始まり）。問題は並べ替えられるので、中身そのもので覚える */
const uploading = new Map<DraftQuestion, Set<number>>();
/** 「選択肢の画像」を「付ける」にした問題。画像が入っている問題・送っている問題は、ここに無くても付ける */
const withImages = new Set<DraftQuestion>();
/** 制限時間で「カスタム」を選んだ問題。打った値が10秒などでも、入力欄を出したままにする */
const customSeconds = new WeakSet<DraftQuestion | DraftTiebreak>();

const showsImages = (question: DraftQuestion) =>
  withImages.has(question) || hasImages(question) || uploading.has(question);

const dirty = () => JSON.stringify(draft) !== clean;

// ---- 通知と確認 ----

let toastTimer: ReturnType<typeof setTimeout> | undefined;

function toast(message: string, failed = false) {
  const box = element("toast");
  // 編集のモーダルより下にある知らせは見えないので、開いている間は中に出す
  const modal = element<HTMLDialogElement>("q-dialog");
  const host = modal.open ? modal : document.querySelector(".dock")!;
  if (box.parentElement !== host) host.prepend(box);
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

/** 画面の上の帯。`key`が同じものは置き換える */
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
  // 読み込んだ後に直し始めたら、取り消しは出さない（直した分まで消えるため）
  banner("csv", null);
  persist();
  if (checking) {
    check();
    showErrors();
  }
  showTitles();
  showSummary();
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

/**
 * 二者択一などの切り替え。項目名を左・切り替えを右に置く行にするため、fieldsetではなく
 * `radiogroup`で組む（legendは横に並べられない）
 */
function segment<T extends string>(name: string, label: string, options: [T, string][], value: T, set: (value: T) => void) {
  const text = node("span", "", label);
  text.id = `${name}-label`;
  const box = node(
    "div",
    "field",
    node("div", "lab", text),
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
  box.setAttribute("role", "radiogroup");
  box.setAttribute("aria-labelledby", text.id);
  return box;
}

/** オン・オフのスイッチ。切り替えると説明が変わるので欄を作り直す */
function switchField(id: string, label: string, checked: boolean, set: (value: boolean) => void, hint: string) {
  const input = node("input", "switch");
  input.type = "checkbox";
  input.id = id;
  input.checked = checked;
  input.setAttribute("role", "switch");
  input.addEventListener("change", () => {
    set(input.checked);
    restructured(id);
  });
  const title = node("label", "", label);
  title.htmlFor = id;
  const explain = node("p", "hint", hint);
  explain.id = `${id}-hint`;
  input.setAttribute("aria-describedby", explain.id);
  const box = node("div", "field", node("div", "lab", title), input, explain);
  box.dataset.path = id;
  return box;
}

/** 区切り線で行を並べるまとまり。`heading`はまとまりの小見出し */
function group(heading: string, ...children: Node[]) {
  return node("div", "grp", ...(heading ? [node("h3", "gcap", heading)] : []), ...children);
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

/** 見出しと目次に付ける色付きの印 */
const ICONS = {
  basic: "基",
  progress: "⏱",
  teams: "👥",
  questions: "Q",
  tiebreaks: "＝",
} as const;

function icon(key: keyof typeof ICONS) {
  const mark = node("span", `ic ic-${key}`, ICONS[key]);
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

/** 見出しのテキスト。`note`は見出しの横に小さく添える */
function heading(key: keyof typeof ICONS, text: string, note = "") {
  return node("h2", "", icon(key), text, ...(note ? [node("small", "", note)] : []));
}

function section(id: keyof typeof ICONS, title: string, note: string, ...children: Node[]) {
  const box = node("section", "sec", heading(id, title, note), ...children);
  box.id = id;
  return box;
}

function basicSection() {
  const title = field("title", "大会名", textInput("title", draft.title, (value) => (draft.title = value), "例: 秋のクイズ大会", 100));
  return section(
    "basic",
    "基本",
    "",
    group(
      "",
      title,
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
      switchField(
        "screenQr",
        "スクリーンにQRコードを出す",
        draft.screenQr !== false,
        (value) => (draft.screenQr = value),
        draft.screenQr === false
          ? "待機中のスクリーンにQRコードを映しません。QRポスターを印刷して配ってください。"
          : "待機中のスクリーンに参加用のQRコードを映します。",
      ),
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
    "grp",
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
  const add = button("＋ チームを追加", "add-row", () => {
    draft.teams.push(newTeam(draft.teams));
    restructured(`team-${draft.teams.length - 1}-name`);
  }, "add-team");
  add.disabled = draft.teams.length >= 50;
  list.append(add);
  return section(
    "teams",
    "チーム",
    `${draft.teams.length}チーム`,
    list,
    teamScoringField(),
    node("p", "foot", "参加URL用のチームコードは自動で決まり、名前や色を直しても変わりません。"),
  );
}

/** チームの戦い方。選択肢ごとに説明を添える */
function teamScoringField() {
  const options: [TeamScoring, string, string][] = [
    ["average", "全員が回答・平均点", "一人ひとりが回答し、チームの点数はメンバーの平均。人数の違うチームでも比べやすい"],
    ["sum", "全員が回答・合計点", "一人ひとりが回答し、チームの点数はメンバーの合計"],
    [
      "shared",
      "1チーム1回答",
      "チームの誰が押してもよく、チームの回答は1つ。押し直せるかは「締め切りまでの回答の変更」に従う。順位はチームだけ",
    ],
  ];
  const title = node("h3", "gcap", "チームの戦い方");
  title.id = "scoring-label";
  const box = node(
    "div",
    "grp team-scoring",
    title,
    node(
      "div",
      "options",
      ...options.map(([key, label, description]) => {
        const radio = node("input");
        radio.type = "radio";
        radio.name = "scoring";
        radio.id = `scoring-${key}`;
        radio.checked = draft.teamScoring === key;
        radio.addEventListener("change", () => {
          draft.teamScoring = key;
          restructured(radio.id);
        });
        return node("label", "option", radio, node("span", "", node("b", "", label), node("small", "", description)));
      }),
    ),
  );
  box.setAttribute("role", "radiogroup");
  box.setAttribute("aria-labelledby", title.id);
  box.dataset.path = "teamScoring";
  return box;
}

const questionTitle = (question: { q: string }) => question.q.trim() || "（問題文が未入力）";

/** 閉じていても分かるように、問題の見出しの下に並べる要約（選択肢の数・点数・秒数・正解） */
function questionMeta(question: DraftQuestion) {
  const { symbols } = choiceSymbols(question.choices, question.images);
  const marks = question.choices.length === 2 && question.choices[0] === "〇" && question.choices[1] === "×";
  const kind = pickKind(question);
  const picks = decodePicks(question.answer);
  const items: [string, string][] = [
    [marks ? "〇×" : `${question.choices.length}択`, ""],
    ...(kind === "multi"
      ? [[question.hideCount ? "複数・数は伏せる" : `複数・${picks.length}つ`, "multi"] as [string, string]]
      : kind === "order"
        ? [["順番", "order"] as [string, string]]
        : []),
    [`${question.points.trim() || "1"}点`, ""],
    [`${question.seconds.trim() || draft.defaultSeconds.trim() || DEFAULT_SECONDS}秒`, ""],
    // 複数・順番は、正解が揃うまで「未選択」とする（保存の検査と同じ）
    question.answer && (kind === "single" || (kind === "multi" ? picks.length >= 2 : picks.length === question.choices.length))
      ? [`正解 ${formatCode(kind, question.answer, symbols)}`, "ok"]
      : ["正解が未選択", "no"],
  ];
  const box = node("span", "meta", ...items.map(([text, className]) => node("span", className, text)));
  box.setAttribute("aria-hidden", "true");
  return box;
}

async function removeQuestion<T extends { q: string }>(list: T[], item: T, name: string, focus: string) {
  if (item.q.trim() && !(await ask(`${name}を削除`, item.q, "削除する"))) return;
  list.splice(list.indexOf(item), 1);
  editing = null;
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
  if (index < 0 || editing !== question) return;
  const card = element("q-dialog-body");
  const { symbols } = choiceSymbols(question.choices, question.images);
  // 送っている間は「付けない」にできない（送り終えた画像が付く先が無くなる）
  const off = element<HTMLInputElement>(`q-${index}-images-no`);
  if (off) off.disabled = uploading.has(question);
  card.querySelectorAll(".choice-row").forEach((row, at) => {
    row.querySelector(".mark")!.textContent = symbols[at] ?? String(at + 1);
    row.querySelector("[data-slot]")?.replaceWith(imageSlot(question, index, at));
    row.querySelector("[data-actions]")?.replaceWith(imageActions(question, index, at));
    // 送っている間に選択肢を詰めると、画像が別の選択肢に付く
    row.querySelector<HTMLButtonElement>(".remove")!.disabled =
      question.choices.length <= minChoices(question) || uploading.has(question);
  });
}

/** 選択肢を減らせる下限。複数選択・順番選択は3個 */
const minChoices = (question: DraftQuestion) => (pickKind(question) === "single" ? 2 : MIN_PICK_CHOICES);

/** 選択肢の行の「正解」の操作。1つ選ぶはラジオ、複数はチェック、順番は押した順に番号を付けるボタン */
function correctControl(question: DraftQuestion, index: number, at: number) {
  const kind = pickKind(question);
  const id = `q-${index}-answer-${at}`;
  if (kind === "order") {
    const position = decodePicks(question.answer).indexOf(at + 1);
    const push = button(position < 0 ? "順番" : `${position + 1}番目`, position < 0 ? "mini order-toggle" : "mini order-toggle on", () => {
      pushOrder(question, at);
      restructured(id);
    }, id);
    push.setAttribute("aria-label", position < 0 ? `選択肢${at + 1}を次の順番にする` : `選択肢${at + 1}は${position + 1}番目`);
    push.disabled = position >= 0;
    return push;
  }
  const input = node("input");
  input.id = id;
  if (kind === "multi") {
    input.type = "checkbox";
    input.checked = decodePicks(question.answer).includes(at + 1);
    input.addEventListener("change", () => {
      toggleCorrect(question, at);
      restructured(id);
    });
  } else {
    input.type = "radio";
    input.name = `answer-${index}`;
    input.checked = question.answer === at + 1;
    input.addEventListener("change", () => {
      question.answer = at + 1;
      restructured(id);
    });
  }
  return node("label", "correct-toggle", input, node("span", "", "正解"));
}

/** 「答え方」の切り替え（#248） */
function pickKindField(question: DraftQuestion, index: number) {
  const name = `q-${index}-kind`;
  const box = segment<PickKind>(
    name,
    "答え方",
    [["single", "1つ選ぶ"], ["multi", "複数選ぶ"], ["order", "順番に選ぶ"]],
    pickKind(question),
    (value) => setPickKind(question, value),
  );
  box.dataset.path = `questions[${index + 1}].type`;
  const kind = pickKind(question);
  if (kind === "single") return box;
  return withHint(
    box,
    kind === "multi"
      ? "正解をすべてチェックします（2つ以上）。全部の正解を選んだ人だけが正解です（部分点なし）。"
      : "正しい順に「順番」を押します。全部の選択肢を並べ、完全に同じ順の人だけが正解です。正解発表は司会の操作で1つずつ出します。",
  );
}

/** 複数選択の「正解の数を参加者に伝える」スイッチ */
function hideCountField(question: DraftQuestion, index: number) {
  const box = switchField(
    `q-${index}-show-count`,
    "正解の数を参加者に伝える",
    !question.hideCount,
    (value) => {
      if (value) delete question.hideCount;
      else question.hideCount = true;
    },
    question.hideCount
      ? "数は伏せます。1つ以上選べば送信できます。"
      : "スマホとスクリーンに「Nつ選んでください」と出し、その数を選んだときだけ送信できます。",
  );
  box.dataset.path = `questions[${index + 1}].hideCount`;
  return box;
}

function choiceRows(question: DraftQuestion, index: number) {
  const path = `questions[${index + 1}]`;
  const { symbols } = choiceSymbols(question.choices, question.images);
  const images = showsImages(question);
  const kind = pickKind(question);
  const rows = question.choices.map((choice, at) => {
    const input = textInput(`q-${index}-choice-${at}`, choice, (value) => (question.choices[at] = value), `選択肢${symbols[at] ?? at + 1}を入力`, 100);
    input.setAttribute("aria-label", `選択肢${at + 1}`);
    const remove = button("×", "mini del remove", () => {
      removeChoice(question, at);
      restructured(`q-${index}-add-choice`);
    });
    remove.disabled = question.choices.length <= minChoices(question) || uploading.has(question);
    remove.setAttribute("aria-label", `選択肢${at + 1}を削除`);
    const row = node(
      "div",
      images ? "choice-row" : "choice-row no-image",
      node("span", `mark k${at + 1}`, symbols[at] ?? String(at + 1)),
      ...(images ? [imageSlot(question, index, at)] : []),
      node("div", "choice-input", input, ...(images ? [imageActions(question, index, at)] : [])),
      node("div", "choice-acts", correctControl(question, index, at), remove),
    );
    row.dataset.path = `${path}.choices[${at + 1}]`;
    return row;
  });
  const add = button("＋ 選択肢を追加", "mini", () => {
    addChoice(question);
    restructured(`q-${index}-choice-${question.choices.length - 1}`);
  }, `q-${index}-add-choice`);
  add.hidden = question.choices.length >= 4;
  const order = kind === "order" ? orderSummary(question, index, symbols) : null;
  const legend = kind === "multi" ? "選択肢と正解（正解をすべてチェック）" : kind === "order" ? "選択肢と正しい順番（正しい順に「順番」を押す）" : "選択肢と正解";
  const box = node("fieldset", "field", node("legend", "", legend), node("div", "choices", ...rows), ...(order ? [order] : []), add);
  box.dataset.path = `${path}.answer`;
  return box;
}

/** 順番選択の、今の正解の並びと「順番をやり直す」 */
function orderSummary(question: DraftQuestion, index: number, symbols: string[]) {
  const reset = button("順番をやり直す", "mini", () => {
    question.answer = 0;
    restructured(`q-${index}-answer-0`);
  }, `q-${index}-order-reset`);
  reset.disabled = question.answer === 0;
  return node(
    "p",
    "order-summary",
    node("span", "", question.answer ? `正解：${formatCode("order", question.answer, symbols)}` : "正解：まだ並べていません"),
    reset,
  );
}

/** 「選択肢の画像」の切り替え。画像が入っていれば、外してよいかを確かめてから「付けない」にする */
function imageToggle(question: DraftQuestion, index: number) {
  const name = `q-${index}-images`;
  const box = segment<"no" | "yes">(name, "選択肢の画像", [["no", "付けない"], ["yes", "付ける"]], showsImages(question) ? "yes" : "no", (value) => {
    if (value === "yes") {
      withImages.add(question);
      return;
    }
    if (!hasImages(question)) {
      withImages.delete(question);
      return;
    }
    // 確かめている間は「付ける」のまま描き直す
    void (async () => {
      if (!(await ask("選択肢の画像を外す", "この問題の選択肢に付けた画像をすべて外します。", "画像を外す"))) return;
      clearImages(question);
      withImages.delete(question);
      restructured(`q-${draft.questions.indexOf(question)}-images-no`);
    })();
  });
  box.dataset.path = `questions[${index + 1}].images`;
  box.querySelector<HTMLInputElement>(`#${name}-no`)!.disabled = uploading.has(question);
  if (!showsImages(question)) return box;
  return withHint(box, "画像は自動で縮小します。画面では横4：縦3の枠に全体を表示します。画像があれば、文字は空欄でもかまいません。");
}

/** 一覧の1行。編集はモーダルで行う */
function itemRow(
  item: DraftQuestion | DraftTiebreak,
  index: number,
  prefix: "q" | "t",
  name: string,
  meta: HTMLElement,
  move: HTMLButtonElement[],
  marks: Node[] = [],
) {
  const edit = button("編集", "mini edit", () => {
    editing = item;
    editingCut = false;
    render();
  }, `${prefix}-${index}-edit`);
  edit.setAttribute("aria-label", `${name}を編集`);
  edit.setAttribute("aria-haspopup", "dialog");
  const head = node(
    "div",
    "qhead",
    node("span", "qno", String(index + 1)),
    ...marks,
    node("span", "qmain", node("span", "qtitle", questionTitle(item)), meta),
    ...move,
    edit,
  );
  const card = node("div", "qcard", head);
  card.id = `${prefix === "q" ? "question" : "tiebreak"}-${index}`;
  card.dataset.path = `${prefix === "q" ? "questions" : "tiebreakQuestions"}[${index + 1}]`;
  return card;
}

function questionCard(question: DraftQuestion, index: number) {
  const name = `第${index + 1}問`;
  return itemRow(question, index, "q", name, questionMeta(question), moveButtons(draft.questions, index, "q", name), question.ai ? [aiChip()] : []);
}

/**
 * 問題ごとの制限時間。`fallback`は空欄（初期値）のときの秒数。
 * 初期値が10・15・20秒なら、空欄はその秒数を選んだ状態にする。保存する設定は秒数だけを持ち、
 * 「初期値に従う」と同じ秒数の指定を区別できないので、別の選択肢にしない
 */
function secondsField(question: DraftQuestion | DraftTiebreak, path: string, id: string, fallback: number) {
  const preset = SOUND_SECONDS.find((seconds) => seconds === fallback);
  const stored = secondsChoice(question.seconds, customSeconds.has(question));
  const choice: SecondsChoice = stored === "default" && preset ? `${preset}` : stored;
  const box = segment<SecondsChoice>(
    id,
    "制限時間",
    [
      ...(preset ? [] : [["default", `初期値（${fallback}秒）`] as [SecondsChoice, string]]),
      ...SECONDS_OPTIONS,
      ["custom", "カスタム"],
    ],
    choice,
    (value) => {
      if (value === "custom") {
        customSeconds.add(question);
        // 今の秒数から直し始められるようにする
        if (!question.seconds.trim()) question.seconds = String(fallback);
        return;
      }
      customSeconds.delete(question);
      // 初期値と同じ秒数は空欄にして、初期値を変えたら追従するようにする
      question.seconds = value === "default" || value === String(fallback) ? "" : value;
    },
  );
  box.classList.add("seconds-field");
  const silent = choice === "custom" || choice === "default";
  if (choice === "custom") {
    const input = numberInput(`${id}-value`, question.seconds, (value) => (question.seconds = value), `空欄は${fallback}秒`);
    input.setAttribute("aria-label", "カスタムの制限時間（秒）");
    const custom = node("div", "unit", input, node("span", "", "秒"));
    // 誤りは入力欄に出す
    custom.dataset.path = path;
    box.append(custom);
  } else {
    box.dataset.path = path;
  }
  if (silent) box.append(node("p", "hint", SOUND_NOTE));
  return box;
}

function questionFields(question: DraftQuestion, index: number) {
  const path = `questions[${index + 1}]`;
  return [
    field(`${path}.q`, "問題文", textArea(`q-${index}-q`, question.q, (value) => (question.q = value), "問題文を入力")),
    pickKindField(question, index),
    imageToggle(question, index),
    choiceRows(question, index),
    ...(pickKind(question) === "multi" ? [hideCountField(question, index)] : []),
    field(`${path}.points`, "点数", numberInput(`q-${index}-points`, question.points, (value) => (question.points = value), "1")),
    secondsField(question, `${path}.seconds`, `q-${index}-seconds`, Number(draft.defaultSeconds)),
    field(`${path}.note`, "解説（任意）", textArea(`q-${index}-note`, question.note, (value) => (question.note = value), "正解発表で表示します")),
  ];
}

/** 編集している問題のモーダルを、今の下書きに合わせる。編集していなければ閉じる */
function renderDialog() {
  const dialog = element<HTMLDialogElement>("q-dialog");
  const body = element("q-dialog-body");
  const question = draft.questions.find((item) => item === editing);
  const tiebreak = draft.tiebreakQuestions.find((item) => item === editing);
  if ((!question && !tiebreak) || (editingCut && !question?.cut)) {
    editing = null;
    body.replaceChildren();
    if (dialog.open) dialog.close();
    document.querySelector(".dock")!.prepend(element("toast"));
    return;
  }
  const index = question ? draft.questions.indexOf(question) : draft.tiebreakQuestions.indexOf(tiebreak!);
  element("q-dialog-no").textContent = String(index + 1);
  element("q-dialog-title").textContent = !question ? `同点決勝${index + 1}を編集` : editingCut ? `第${index + 1}問の後の区切り` : `第${index + 1}問を編集`;
  element("q-dialog-delete").textContent = editingCut ? "区切りを外す" : "この問題を削除";
  const scroll = body.scrollTop;
  body.replaceChildren(...(!question ? tiebreakFields(tiebreak!, index) : editingCut ? cutFields(question, index) : questionFields(question, index)));
  if (!dialog.open) dialog.showModal();
  body.scrollTop = scroll;
}

async function removeEditing() {
  const question = draft.questions.find((item) => item === editing);
  const tiebreak = draft.tiebreakQuestions.find((item) => item === editing);
  if (question && editingCut) {
    delete question.cut;
    editing = null;
    restructured(`q-${draft.questions.indexOf(question)}-cut-add`);
  } else if (question) {
    await removeQuestion(draft.questions, question, `第${draft.questions.indexOf(question) + 1}問`, "add-question");
  } else if (tiebreak) {
    await removeQuestion(draft.tiebreakQuestions, tiebreak, `同点決勝${draft.tiebreakQuestions.indexOf(tiebreak) + 1}`, "add-tiebreak");
  }
}

function setupDialog() {
  const dialog = element<HTMLDialogElement>("q-dialog");
  element("q-dialog-close").addEventListener("click", () => dialog.close());
  element("q-dialog-done").addEventListener("click", () => dialog.close());
  element("q-dialog-delete").addEventListener("click", () => void removeEditing());
  // 「完了」・×・Escのどれで閉じても、一覧の同じ問題へ戻る
  dialog.addEventListener("close", () => {
    const item = editing;
    const cut = editingCut;
    if (!item || dialog.open) return;
    editing = null;
    render();
    const question = draft.questions.findIndex((other) => other === item);
    const tiebreak = draft.tiebreakQuestions.findIndex((other) => other === item);
    element(question < 0 ? `t-${tiebreak}-edit` : cut ? `q-${question}-cut-open` : `q-${question}-edit`)?.focus();
  });
}

const CUT_TYPES: [DraftCut["type"], string][] = [["live", "当日に決める"], ["points", "◯点以上で通過"], ["percent", "下位◯%が脱落"]];

const sectionNumber = (index: number) => draft.questions.slice(0, index + 1).filter((item) => item.cut).length;

/** 一覧に出す、区切りの今の条件 */
function cutSummary(cut: DraftCut) {
  if (cut.type === "live") return "当日に決める";
  const value = cut.value.trim() || "◯";
  return cut.type === "points" ? `${value}点以上で通過` : `下位${value}%が脱落`;
}

/** 問題の後の、セクションの区切り（足切り）。一覧では1行で、条件はモーダルで決める */
function cutRow(question: DraftQuestion, index: number) {
  const id = `q-${index}-cut`;
  const cut = question.cut;
  if (!cut) {
    const add = button("＋ ここでセクションを区切る", "cut-add", () => {
      question.cut = { type: "live", value: "" };
      restructured(`${id}-open`);
    }, `${id}-add`);
    add.setAttribute("aria-label", `第${index + 1}問の後でセクションを区切る`);
    return add;
  }

  const open = button("", "cut-row", () => {
    editing = question;
    editingCut = true;
    render();
  }, `${id}-open`);
  const more = node("i", "", "›");
  more.setAttribute("aria-hidden", "true");
  open.append(node("b", "", `✂ 第${sectionNumber(index)}セクションはここまで`), node("span", "", cutSummary(cut)), more);
  open.setAttribute("aria-haspopup", "dialog");
  open.dataset.path = `questions[${index + 1}].cut`;
  return open;
}

function cutFields(question: DraftQuestion, index: number) {
  const id = `q-${index}-cut`;
  const cut = question.cut!;
  const path = `questions[${index + 1}].cut`;
  const type = segment<DraftCut["type"]>(id, "条件", CUT_TYPES, cut.type, (type) => {
    if (type !== cut.type) cut.value = type === "percent" ? "30" : type === "points" ? "3" : "";
    cut.type = type;
  });
  type.dataset.path = path;
  return [
    node("p", "cut-title", `✂ ここまでが第${sectionNumber(index)}セクション（足切り）`),
    type,
    ...(cut.type === "live"
      ? []
      : [
          field(
            `${path}.value`,
            cut.type === "points" ? "通過に必要な、このセクションの得点" : "脱落する割合（1〜99%）",
            numberInput(`${id}-value`, cut.value, (value) => (cut.value = value)),
          ),
        ]),
    node(
      "p",
      "hint",
      cut.type === "live"
        ? "正解発表の後に、司会が得点を見て条件を決めます。"
        : "司会の画面に、この条件を入れた状態で出ます。当日に変えられます。",
    ),
  ];
}

function addQuestion(question: DraftQuestion) {
  draft.questions.push(question);
  editing = question;
  editingCut = false;
  restructured(`q-${draft.questions.length - 1}-q`);
}

function questionSection() {
  const list = node(
    "div",
    "grp qlist",
    ...draft.questions.flatMap((question, index) => [
      questionCard(question, index),
      // 足切りは個人戦だけ
      ...(draft.mode === "individual" ? [cutRow(question, index)] : []),
    ]),
  );
  list.dataset.path = "questions";
  const add = button("＋ 問題を追加", "btn add", () => addQuestion(newQuestion()), "add-question");
  const marks = button("＋ 〇×問題を追加", "btn add", () => addQuestion(newQuestion(["〇", "×"])));
  add.disabled = marks.disabled = draft.questions.length >= MAX_QUESTIONS;
  const buttons = node("div", "pair", add, marks);
  if (ai.available) {
    const open = button("✨ AIで問題を作る", "btn ai full add", () => {
      ai.open = !ai.open;
      renderAi();
      if (ai.open) element("ai-theme")?.focus();
    }, "ai-open");
    open.setAttribute("aria-expanded", String(ai.open));
    open.setAttribute("aria-controls", "ai-box");
    buttons.append(open);
  }
  return section("questions", "問題", `${draft.questions.length}問`, csvBar(), list, buttons, aiBox());
}

// ---- CSVの書き出しと読み込み ----

/** CSVのファイルの上限。問題を上限まで入れても数百KBに収まる */
const CSV_MAX_BYTES = 2 * 1024 * 1024;

function exportCsv() {
  const url = URL.createObjectURL(new Blob([questionsToCsv(draft)], { type: "text/csv" }));
  const anchor = link("", url);
  anchor.download = `${eventId}-questions.csv`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const countText = ({ questions, tiebreakQuestions }: Questions) =>
  `通常${questions.length}問・同点決勝${tiebreakQuestions.length}問`;

/** 送っている画像は元の問題に入るので、問題を入れ替えると失われる */
function sendingImages(action: string) {
  if (uploading.size === 0) return false;
  toast(`画像を送っています。終わってから${action}ください`, true);
  return true;
}

/** 通常の問題と同点決勝の問題を入れ替える */
function replaceQuestions({ questions, tiebreakQuestions }: Questions) {
  draft.questions = questions;
  draft.tiebreakQuestions = tiebreakQuestions;
  editing = null;
  withImages.clear();
  restructured();
}

async function importCsv(file: File) {
  if (sendingImages("読み込んで")) return;
  if (file.size > CSV_MAX_BYTES) {
    toast("ファイルが大きすぎます。書き出したCSVを編集して読み込んでください", true);
    return;
  }
  let text: string;
  try {
    text = decodeCsv(new Uint8Array(await file.arrayBuffer()));
  } catch {
    toast("ファイルを読み込めませんでした。もう一度選んでください", true);
    return;
  }
  const result = questionsFromCsv(text);
  if (!result.ok) {
    toast(result.error, true);
    return;
  }
  const before: Questions = { questions: draft.questions, tiebreakQuestions: draft.tiebreakQuestions };
  const confirmed = await ask(
    "CSVの内容に置き換える",
    `画面の問題（${countText(before)}）を、「${file.name}」の内容（${countText(result)}）に置き換えます。「保存する」を押すまで大会には反映されません。`,
    "置き換える",
  );
  if (!confirmed) return;
  // 誤りがあれば、すぐに示す
  checking = true;
  replaceQuestions(result);
  banner(
    "csv",
    "info",
    node("b", "", `CSVを読み込みました（${countText(result)}）。`),
    "内容を確かめて「保存する」を押してください。 ",
    button("読み込む前に戻す", "text-link", () => {
      if (!sendingImages("戻して")) replaceQuestions(before);
    }),
  );
  scrollTo({ top: 0 });
}

function csvBar() {
  const input = node("input");
  input.type = "file";
  input.accept = ".csv,text/csv";
  input.id = "csv-file";
  input.setAttribute("aria-label", "CSVを読み込む");
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    // 同じファイルを選び直せるようにする
    input.value = "";
    if (file) void importCsv(file);
  });
  return node(
    "div",
    "grp csvbar",
    node(
      "div",
      "csv-text",
      node("b", "", "Excelでまとめて編集"),
      node("small", "", "通常の問題と同点決勝の問題を、1つのCSVで出し入れします"),
    ),
    node(
      "div",
      "csv-buttons",
      button("↓ CSVを書き出す", "btn", exportCsv, "csv-export"),
      node("label", "file btn", input, node("span", "", "↑ CSVを読み込む")),
    ),
  );
}

// ---- AIで問題を作る（管理キーだけ） ----

const aiChip = () => {
  const chip = node("span", "chip ai", "AI");
  chip.title = "AIが作った問題。正解を確かめてから保存してください";
  return chip;
};

const ai = {
  /** 管理キーで入っているか（サーバーに確かめる） */
  available: false,
  /** AIのキーがサーバーに登録されているか */
  configured: false,
  open: false,
  theme: "",
  count: 5,
  difficulty: "normal" as AiDifficulty,
  style: "choice4" as AiStyle,
  busy: false,
  message: "",
  failed: false,
  candidates: [] as AiQuestion[],
  /** 追加する候補の番号（0始まり） */
  checked: new Set<number>(),
};

/**
 * AIのAPIへ送るキー。管理キーで入っていれば、それが大会ごとの欄に入っていることもある
 * （アクセスキーで入った場合は通行証が入る）。通るかはサーバーが決める。
 */
function aiKey(): string | null {
  const key = store.keyFor(eventId);
  if (key && !key.startsWith("pass.")) return key;
  return store.key();
}

/** AIのAPI。入力ページの`api()`と違い、待ち時間を長く取り、401でも保存したキーは消さない */
async function aiApi(init: RequestInit = {}, timeoutMs = 15_000): Promise<Response | null> {
  const key = aiKey();
  if (!key) return null;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return await fetch(`/api/events/${eventId}/ai-questions`, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: abort.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

/** 管理キーで入っているときだけ、AIの欄を出す */
async function checkAi() {
  try {
    const response = await aiApi();
    if (!response?.ok) return;
    const result = (await response.json()) as AiStatusResult;
    ai.available = true;
    ai.configured = result.configured;
    if (draft) render();
  } catch {
    // 出せないだけで、入力ページはそのまま使える
  }
}

function aiSegment<T extends string>(name: string, label: string, options: [T, string][], value: T, set: (value: T) => void) {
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
        radio.disabled = ai.busy;
        // 下書きではないので、保存の対象にも作り直しにもしない
        radio.addEventListener("change", () => set(key));
        return node("label", "", radio, node("span", "", text));
      }),
    ),
  );
}

function candidateCard(question: AiQuestion, index: number) {
  const box = node("input");
  box.type = "checkbox";
  box.id = `ai-pick-${index}`;
  box.checked = ai.checked.has(index);
  box.addEventListener("change", () => {
    if (box.checked) ai.checked.add(index);
    else ai.checked.delete(index);
    renderAi();
    element(`ai-pick-${index}`)?.focus();
  });
  const { symbols, marksOnly } = choiceSymbols(question.choices);
  const card = node(
    "label",
    box.checked ? "cand" : "cand off",
    box,
    node("span", "cq", question.q),
    node(
      "span",
      "cc",
      ...question.choices.map((choice, at) => {
        const correct = at + 1 === question.answer;
        const mark = marksOnly ? choice : `${symbols[at]} ${choice}`;
        return node("span", correct ? "ok" : "", correct ? `✓ ${mark}` : mark);
      }),
    ),
    ...(question.note ? [node("span", "cn", `解説: ${question.note}`)] : []),
  );
  return card;
}

function aiBox() {
  const box = node("div", "aibox");
  box.id = "ai-box";
  box.hidden = !ai.available || !ai.open;
  if (box.hidden) return box;

  const close = button("閉じる", "mini", () => {
    ai.open = false;
    renderAi();
    element("ai-open")?.focus();
  });
  box.append(node("div", "aihead", node("b", "", "✨ AIで問題を作る"), node("span", "chip ai", "管理者のみ"), close));

  if (!ai.configured) {
    box.append(node("p", "hint", "サーバーにAIのキー（ANTHROPIC_API_KEY）が登録されていないため、使えません。"));
    return box;
  }

  const theme = node("input");
  theme.id = "ai-theme";
  theme.value = ai.theme;
  theme.maxLength = 100;
  theme.placeholder = "例：宇宙と天体、昭和の名曲、会社の歴史";
  theme.autocomplete = "off";
  theme.disabled = ai.busy;
  theme.addEventListener("input", () => (ai.theme = theme.value));
  theme.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      void generate();
    }
  });

  const go = button(ai.busy ? "作っています…" : "AIで作る", "btn blue", () => void generate(), "ai-go");
  go.disabled = ai.busy;

  box.append(
    field("ai.theme", "テーマ", theme),
    node(
      "div",
      "ai-row",
      aiSegment("ai-count", "問題数", [["3", "3"], ["5", "5"], ["10", "10"]], String(ai.count) as "3" | "5" | "10", (value) => (ai.count = Number(value))),
      aiSegment<AiDifficulty>("ai-difficulty", "難しさ", [["easy", "やさしい"], ["normal", "ふつう"], ["hard", "むずかしい"]], ai.difficulty, (value) => (ai.difficulty = value)),
      aiSegment<AiStyle>("ai-style", "形式", [["choice4", "4択"], ["marks", "〇×"], ["mixed", "混ぜる"]], ai.style, (value) => (ai.style = value)),
    ),
    go,
  );

  const status = node("p", ai.failed ? "ai-status failed" : "ai-status", ai.message);
  status.setAttribute("role", "status");
  box.append(status);

  if (ai.candidates.length > 0 && !ai.busy) {
    const room = MAX_QUESTIONS - draft.questions.length;
    const add = button(`選んだ${ai.checked.size}問を追加`, "btn blue", addPicked, "ai-add");
    add.disabled = ai.checked.size === 0 || ai.checked.size > room;
    box.append(
      node("div", "cands", ...ai.candidates.map(candidateCard)),
      node("p", "ai-warn", "AIの正解は間違えることがあります。追加した問題は、正解を確かめてから保存してください。"),
      node("div", "pair", button("作り直す", "btn", () => void generate()), add),
    );
  }
  return box;
}

/** AIの欄だけを描き直す（生成を待つ間に他の欄へ入力していても、入力の位置を失わないように） */
function renderAi() {
  element("ai-box")?.replaceWith(aiBox());
  element("ai-open")?.setAttribute("aria-expanded", String(ai.open));
}

async function generate() {
  if (ai.busy) return;
  const theme = ai.theme.trim();
  if (!theme) {
    ai.message = "テーマを入力してください";
    ai.failed = true;
    renderAi();
    element("ai-theme")?.focus();
    return;
  }
  ai.busy = true;
  ai.failed = false;
  ai.message = `${ai.count}問を作っています。20秒〜1分ほどかかります…`;
  renderAi();
  const started = Date.now();
  const body: AiQuestionsRequest = {
    theme,
    count: ai.count,
    difficulty: ai.difficulty,
    style: ai.style,
    // 下書きにある問題と重ならないように伝える
    avoid: draft.questions.map((question) => question.q.trim()).filter(Boolean),
  };
  try {
    const response = await aiApi({ method: "POST", body: JSON.stringify(body) }, 150_000);
    if (!response) throw new Refused("管理キーで入り直してください");
    const result = (await response.json()) as AiQuestionsResult;
    if (!result.ok) throw new Refused(response.status === 401 ? "管理キーで入り直してください" : result.error);
    ai.candidates = result.questions;
    ai.checked = new Set(result.questions.map((_, index) => index));
    const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
    ai.message = `${result.questions.length}問の候補ができました（${seconds}秒）。追加する問題にチェックを付けてください。`;
  } catch (error) {
    ai.failed = true;
    ai.message =
      error instanceof Refused
        ? error.message
        : error instanceof DOMException && error.name === "AbortError"
          ? "AIの応答が時間内に届きませんでした。問題数を減らしてお試しください"
          : "通信できませんでした。もう一度お試しください";
  } finally {
    ai.busy = false;
    renderAi();
    (element("ai-add") ?? element("ai-go"))?.focus();
  }
}

function addPicked() {
  const picked = ai.candidates.filter((_, index) => ai.checked.has(index));
  const added = appendAi(draft, picked);
  if (added.length === 0) return;
  ai.candidates = [];
  ai.checked.clear();
  ai.failed = false;
  ai.message = `${added.length}問を下書きに追加しました。正解を確かめてから「保存する」を押してください。`;
  restructured();
  const first = draft.questions.indexOf(added[0]!);
  element(`question-${first}`)?.scrollIntoView({ block: "center" });
  element(`q-${first}-edit`)?.focus({ preventScroll: true });
}

function tiebreakMeta(question: DraftTiebreak) {
  const answer = question.answer.trim();
  const items: [string, string][] = [
    [`${question.seconds.trim() || TIEBREAK_SECONDS}秒`, ""],
    answer ? [`正解 ${answer}${question.unit.trim()}`, "ok"] : ["正解が未入力", "no"],
  ];
  const box = node("span", "meta", ...items.map(([text, className]) => node("span", className, text)));
  box.setAttribute("aria-hidden", "true");
  return box;
}

function tiebreakFields(question: DraftTiebreak, index: number) {
  const path = `tiebreakQuestions[${index + 1}]`;
  return [
    field(`${path}.q`, "問題文", textArea(`t-${index}-q`, question.q, (value) => (question.q = value), "例: 東京タワーの高さは何m？")),
    node(
      "div",
      "field-row",
      field(`${path}.answer`, "正解の数値", textInput(`t-${index}-answer`, question.answer, (value) => (question.answer = value))),
      field(`${path}.unit`, "単位（任意）", textInput(`t-${index}-unit`, question.unit, (value) => (question.unit = value), "", 20)),
    ),
    secondsField(question, `${path}.seconds`, `t-${index}-seconds`, TIEBREAK_SECONDS),
  ];
}

function tiebreakSection() {
  const list = node(
    "div",
    "grp qlist",
    ...draft.tiebreakQuestions.map((question, index) => {
      const name = `同点決勝${index + 1}`;
      return itemRow(question, index, "t", name, tiebreakMeta(question), moveButtons(draft.tiebreakQuestions, index, "t", name));
    }),
  );
  list.dataset.path = "tiebreakQuestions";
  const add = button("＋ 数値の問題を追加", "btn add", () => {
    const question = newTiebreakQuestion();
    draft.tiebreakQuestions.push(question);
    editing = question;
    editingCut = false;
    restructured(`t-${draft.tiebreakQuestions.length - 1}-q`);
  }, "add-tiebreak");
  add.disabled = draft.tiebreakQuestions.length >= 20;
  return section(
    "tiebreaks",
    "同点決勝の問題",
    "数値の予想",
    list,
    add,
    node("p", "foot", "同点になった人だけが数値を予想し、正解に近い順に順位を決めます。無くても大会はできます。"),
  );
}

// ---- 進行の設定 ----

const HELPS: Record<string, string[]> = {
  defaultSeconds: [
    "新しい問題の制限時間になります。問題ごとにこれと同じ秒数を選んでいる問題は、ここを変えると一緒に変わります。違う秒数の問題はそのままです。",
    `ほかの秒数は、問題ごとに「カスタム」で入力します。カウントダウンの効果音は、制限時間が${SOUND_LIMITS}の問題だけで鳴ります（秒数ごとに大会の一覧で登録します）。`,
  ],
  graceSeconds: [
    "制限時間が0になってから、回答を受け付け続ける時間です。電波の弱い会場で、0秒の直前に押した回答が届くのを待つために使います。",
    "スマホのボタンは制限時間が0になった時点で押せなくなり、猶予時間が終わると自動で締め切ります。",
  ],
  allowChange: [
    "「できる」にすると、締め切りまで何度でも押し直せて、最後に押したものが回答になります。「できない」は最初に押したものだけが有効です。",
    "チーム戦の「1チーム1回答」では、チームの誰かが押した回答がチームの回答です。「できる」ならチームの誰でも上書きでき、「できない」なら最初に押した1回だけが有効です。",
  ],
  revealHighlight: [
    "自動：司会用画面の「回答人数を確認」を押すと選択肢ごとの人数が出て、下の秒数の後に正解が光ります。",
    "司会の操作：人数が出たまま待ち、司会用画面の「正解を出す」を押したときに正解が光ります。間を取りたい演出に使います。",
  ],
  rankingSize: [
    "スクリーンと参加者のスマホのランキングに出す人数です。チーム戦のチームの順位は、この人数にかかわらず全チームを出します。",
  ],
  tiebreak: [
    "指定した順位までに同じ点数の人がいるとき、その人たちだけに数値を予想する問題（例：東京タワーの高さは何m？）を出し、正解に近い順に順位を決めます。",
    "問題は「問題」の画面の「同点決勝の問題」で登録します。出すかどうかは、当日に司会用画面で決められます。",
    "チーム戦では、同じ点数のチームを分けます。予想はチームで1つで、チームの誰が送ってもかまいません。",
    "回答時間：指定した順位までに同じ点数の人がいるとき、正解した問題の回答時間（出題から押すまでの秒数）の合計が短い順に並べます。問題は出しません。",
    "チーム戦の回答時間は戦い方に合わせます。平均はメンバーの合計の平均、合計はメンバーの合計の総和、1チーム1回答はチームの回答の合計です。",
  ],
};

/** 押すとその場に説明が開く「?」と、その説明 */
function help(key: string, name: string): [HTMLButtonElement, HTMLElement] {
  const box = node("div", "explain", ...HELPS[key]!.map((text) => node("p", "", text)));
  box.id = `help-${key}`;
  const open = helpsOpen.has(key);
  box.hidden = !open;
  const toggle = button("?", "help", () => {
    const next = box.hidden;
    box.hidden = !next;
    toggle.setAttribute("aria-expanded", String(next));
    if (next) helpsOpen.add(key);
    else helpsOpen.delete(key);
  }, `help-${key}-button`);
  toggle.setAttribute("aria-label", `${name}の説明`);
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute("aria-controls", box.id);
  return [toggle, box];
}

/** 見出し（と「?」）付きの数値の欄。`unit`は欄の右に出す単位 */
function unitField(
  path: string,
  id: string,
  label: string,
  input: HTMLInputElement,
  unit: string,
  helpKey?: string,
) {
  const title = node("label", "", label);
  title.htmlFor = id;
  const [toggle, box] = helpKey ? help(helpKey, label) : [null, null];
  const head = node("div", "lab", title, ...(toggle ? [toggle] : []));
  const created = node("div", "field", head, ...(box ? [box] : []), node("div", "unit", input, node("span", "", unit)));
  created.dataset.path = path;
  return created;
}

/** 二者択一の切り替えに「?」を付けたもの */
function helpedSegment<T extends string>(
  path: string,
  name: string,
  label: string,
  helpKey: string,
  options: [T, string][],
  value: T,
  set: (value: T) => void,
) {
  const box = segment(name, label, options, value, set);
  const [toggle, explain] = help(helpKey, label);
  // 「?」は項目名の横に置く。組の名前は項目名の文字（`aria-labelledby`）だけなので「?」は混ざらない
  const lab = box.querySelector(".lab")!;
  lab.append(toggle);
  lab.after(explain);
  box.dataset.path = path;
  return box;
}

const noTiebreakNow = () => draft.tiebreakRank.normalize("NFKC").trim() === "0";

/** 同点の決め方の下に出す説明 */
function tiebreakHints(team: boolean): HTMLElement[] {
  if (draft.tiebreakBy === "time") {
    return [
      node(
        "p",
        "hint",
        team
          ? "同じ点数のチームを、正解した問題の回答時間（平均はメンバーの平均・合計はメンバーの総和・1チーム1回答はチームの回答の合計）が短い順に並べます。個人の順位の同点は分けません。数値予想の問題は出しません。"
          : "同じ点数の人を、正解した問題の回答時間の合計が短い順に並べます。数値予想の問題は出しません。",
      ),
    ];
  }
  if (!team) return [];
  return [
    node(
      "p",
      "hint",
      "チーム戦では、同じ点数のチームだけに出題し、チームで1つの予想（チームの誰が送ってもよい）で順位を決めます。個人の順位の同点は分けません。",
    ),
  ];
}

/** 閉じているときにも見せる、今の値の要約 */
function summaryChips(): string[] {
  const seconds = (value: string, fallback: string) => (value.trim() || fallback) + "秒";
  const rank = draft.tiebreakRank.normalize("NFKC").trim();
  return [
    `制限時間 ${seconds(draft.defaultSeconds, String(DEFAULT_SECONDS))}`,
    `猶予 ${seconds(draft.graceSeconds, String(GRACE_SECONDS))}`,
    `回答の変更 ${draft.allowChange ? "できる" : "できない"}`,
    draft.revealHighlight === "manual"
      ? "正解は司会の操作で強調"
      : `正解は${seconds(draft.revealDelaySeconds, "3")}後に自動で強調`,
    `ランキング ${draft.rankingSize.trim() || "10"}人`,
    ...(draft.showAnswerTime ? ["回答時間を表示"] : []),
    rank === "0"
      ? "同点決勝 行わない"
      : `同点決勝 ${draft.tiebreakBy === "time" ? "回答時間 " : ""}${rank || "3"}位まで`,
  ];
}

function showSummary() {
  element("progress-summary")?.replaceChildren(...summaryChips().map((text) => node("span", "", text)));
}

function progressSection() {
  const number = (key: "graceSeconds" | "rankingSize" | "revealDelaySeconds", fallback: string) =>
    numberInput(key, draft[key], (value) => (draft[key] = value), fallback);
  const manual = draft.revealHighlight === "manual";
  const noTiebreak = draft.tiebreakRank.normalize("NFKC").trim() === "0";
  const team = draft.mode === "team";

  const delay = number("revealDelaySeconds", "3");
  delay.disabled = manual;
  const rank = numberInput("tiebreakRank", noTiebreak ? "" : draft.tiebreakRank, (value) => (draft.tiebreakRank = value), "3");
  rank.disabled = noTiebreak;

  const delayField = unitField("revealDelaySeconds", "revealDelaySeconds", "強調するまでの間（人数が出た後）", delay, "秒");
  delayField.classList.add("sub-field");
  delayField.classList.toggle("off", manual);
  const rankField = unitField("tiebreak.upToRank", "tiebreakRank", "対象にする順位", rank, "位まで");
  rankField.classList.add("sub-field");
  rankField.classList.toggle("off", noTiebreak);

  const body = node(
    "div",
    "progress-body",
    group(
      "時間",
      helpedSegment<string>(
        "defaultSeconds",
        "defaultSeconds",
        "制限時間の初期値",
        "defaultSeconds",
        SECONDS_OPTIONS,
        draft.defaultSeconds,
        (value) => (draft.defaultSeconds = value),
      ),
      unitField("graceSeconds", "graceSeconds", "締め切りの猶予時間", number("graceSeconds", String(GRACE_SECONDS)), "秒", "graceSeconds"),
    ),
    group(
      "回答・正解発表",
      helpedSegment<"no" | "yes">(
        "allowChange",
        "change",
        "締め切りまでの回答の変更",
        "allowChange",
        [["no", "できない"], ["yes", "できる"]],
        draft.allowChange ? "yes" : "no",
        (value) => (draft.allowChange = value === "yes"),
      ),
      helpedSegment<RevealHighlight>(
        "revealHighlight",
        "highlight",
        "正解の強調",
        "revealHighlight",
        [["auto", "自動"], ["manual", "司会の操作"]],
        draft.revealHighlight ?? "auto",
        (value) => (draft.revealHighlight = value),
      ),
      delayField,
    ),
    group(
      "ランキング・同点決勝",
      unitField("rankingSize", "rankingSize", "ランキングの表示人数", number("rankingSize", "10"), "人", "rankingSize"),
      switchField(
        "showAnswerTime",
        "回答時間を表示",
        draft.showAnswerTime === true,
        (value) => (draft.showAnswerTime = value),
        draft.showAnswerTime
          ? "スクリーンのランキングと参加者のスマホに、回答にかかった秒数を出します。表示するかどうかで順位の決め方は変わりません。"
          : "回答時間は司会用画面の「参加者」とCSVにだけ出します。オンにすると、スクリーンのランキングと参加者のスマホにも出します。",
      ),
      helpedSegment<TiebreakType | "none">(
        "tiebreak",
        "tiebreak",
        "同点の順位を決める",
        "tiebreak",
        [["numeric", "数値の予想"], ["time", "回答時間"], ["none", "行わない"]],
        noTiebreak ? "none" : draft.tiebreakBy,
        (value) => {
          if (value === "none") {
            draft.tiebreakRank = "0";
            return;
          }
          // 行わないから戻したときだけ初期値の順位にする（決め方の切り替えでは順位を残す）
          if (noTiebreakNow()) draft.tiebreakRank = "3";
          draft.tiebreakBy = value;
        },
      ),
      rankField,
      ...(noTiebreak ? [] : tiebreakHints(team)),
    ),
  );

  const summary = node("summary", "", heading("progress", "進行の設定"), node("span", "toggle-text"), node("div", "chips"));
  summary.querySelector(".chips")!.id = "progress-summary";
  const details = node("details", "", summary, body);
  details.open = progressOpen;
  details.addEventListener("toggle", () => (progressOpen = details.open));
  const box = node("section", "sec progress", details);
  box.id = "progress";
  return box;
}

function goTo(id: string) {
  if (id === "progress" && !progressOpen) {
    progressOpen = true;
    render();
  }
  element(id).scrollIntoView({ block: "start", behavior: "smooth" });
}

function renderOutline() {
  const item = (id: keyof typeof ICONS, label: string, count?: number) => {
    const entry = button("", "", () => goTo(id), `nav-${id}`);
    entry.append(icon(id), node("span", "name", label), ...(count === undefined ? [] : [node("span", "count", String(count))]));
    return node("li", "", entry);
  };
  const sub = (id: string, label: string) => node("li", "sub", button(label, "", () => goTo(id), `nav-${id}`));
  element("outline").replaceChildren(
    ...(part === "questions"
      ? []
      : [
          item("basic", "基本"),
          item("progress", "進行の設定"),
          ...(draft.mode === "team" ? [item("teams", "チーム", draft.teams.length)] : []),
        ]),
    ...(part === "settings"
      ? []
      : [
          item("questions", "問題", draft.questions.length),
          ...draft.questions.map((question, index) => sub(`question-${index}`, `${index + 1}. ${questionTitle(question)}`)),
          item("tiebreaks", "同点決勝の問題", draft.tiebreakQuestions.length),
        ]),
  );
}

/** 入力中の問題文を、見出しと目次へ写す */
function showTitles() {
  element("page-title").textContent = draft.title.trim() || "（大会名が未入力）";
  draft.questions.forEach((question, index) => {
    const title = questionTitle(question);
    const card = element(`question-${index}`);
    const head = card?.querySelector(".qtitle");
    if (head) head.textContent = title;
    card?.querySelector(".meta")?.replaceWith(questionMeta(question));
    const nav = element(`nav-question-${index}`);
    if (nav) nav.textContent = `${index + 1}. ${title}`;
  });
  draft.tiebreakQuestions.forEach((question, index) => {
    const card = element(`tiebreak-${index}`);
    const head = card?.querySelector(".qtitle");
    if (head) head.textContent = questionTitle(question);
    card?.querySelector(".meta")?.replaceWith(tiebreakMeta(question));
  });
}

const PART_TITLES: Record<EditorPart, string> = { all: "大会の設定", questions: "問題", settings: "設定" };

/** パンくずの今の場所。「問題」はメニューの独立した項目なので出さない */
const CRUMB_TITLES: Record<EditorPart, string | null> = { all: "大会の設定", questions: null, settings: "大会名・進行の設定" };

function showPart() {
  const crumb = CRUMB_TITLES[part];
  element("crumbs").hidden = crumb === null;
  element("crumb-current").textContent = crumb;
  element("header-title").textContent = document.title = PART_TITLES[part];
  for (const item of document.querySelectorAll<HTMLAnchorElement>("#menu a[data-view]")) {
    // 全部を1枚で出している間は、入口の「設定」を今の画面にする
    if (item.dataset.view === (part === "questions" ? "questions" : "settings")) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
}

function render() {
  element("form").replaceChildren(
    ...(part === "questions"
      ? []
      : [basicSection(), progressSection(), ...(draft.mode === "team" ? [teamSection()] : [])]),
    ...(part === "settings" ? [] : [questionSection(), tiebreakSection()]),
  );
  renderDialog();
  renderOutline();
  showPart();
  showTitles();
  showSummary();
  showErrors();
}

/** 新しい大会は大会名と問題の両方が要るので、保存するまでは分けない */
const partFor = (next: EditorPart): EditorPart => (base === savedText(null) ? "all" : next);

// ---- 誤り ----

function check() {
  const result = parseConfig(toInput(draft));
  errors = result.ok ? [] : fieldErrors(result.errors);
  return result;
}

/** 誤りのある欄。編集のモーダルの中、一覧の順に探す（開いていない問題は、一覧の行） */
function target(path: string): HTMLElement | null {
  const places = [element("q-dialog-body"), element("form")];
  for (let at = path; at; at = at.replace(/(\.\w+|\[\d+\])$|^\w+$/, "")) {
    for (const place of places) {
      const found = place.querySelector<HTMLElement>(`[data-path="${CSS.escape(at)}"]`);
      if (found) return found;
    }
  }
  return null;
}

function jump(error: FieldError) {
  if (part !== "all" && part !== pathPart(error.path)) setPart(pathPart(error.path));
  const item = /^(questions|tiebreakQuestions)\[(\d+)\](\.cut)?/.exec(error.path);
  if (item) {
    editing = draft[item[1] as "questions" | "tiebreakQuestions"][Number(item[2]) - 1] ?? null;
    editingCut = Boolean(item[3]);
  }
  if (PROGRESS_PATHS.includes(error.path)) progressOpen = true;
  render();
  const found = target(error.path);
  found?.scrollIntoView({ block: "center" });
  // 説明の「?」や並べ替えのボタンは欄より前にあるので、入力欄を先に探す
  const input =
    found?.querySelector<HTMLElement>("input:not([type=file]), textarea") ??
    found?.querySelector<HTMLElement>("button:not(.help)");
  input?.focus({ preventScroll: true });
}

function showErrors() {
  const places = [element("form"), element("q-dialog-body")];
  for (const place of places) {
    for (const message of place.querySelectorAll(".field-error")) message.remove();
    for (const marked of place.querySelectorAll(".bad")) marked.classList.remove("bad");
  }
  for (const marked of element("outline").querySelectorAll(".bad")) marked.classList.remove("bad");

  for (const error of errors) {
    const found = target(error.path);
    if (found) {
      found.classList.add("bad");
      // 一覧の問題は行の印だけ
      if (!found.matches(".qcard, .cut-row")) found.after(node("p", "field-error", error.message));
    }
    const item = /^(questions|tiebreakQuestions)\[(\d+)\]/.exec(error.path);
    if (!item) continue;
    const index = Number(item[2]) - 1;
    if (item[1] === "questions") element(`nav-question-${index}`)?.classList.add("bad");
    if (!error.path.includes(".cut")) {
      element(`${item[1] === "questions" ? "question" : "tiebreak"}-${index}`)?.classList.add("bad");
    }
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

/** 今は保存できない理由は、解けるまで保存の欄の上に出し続ける */
function showBlocked(reason: string | null) {
  const box = element("blocked");
  box.querySelector("strong")!.textContent = reason;
  box.hidden = !reason;
}

/** 保存できないまま「保存する」を押したときは、知らせを増やさず、出ているものを弾ませる */
function nudgeBlocked() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  element("blocked").animate(
    [{ transform: "translateY(0)" }, { transform: "translateY(-10px)" }, { transform: "translateY(0)" }, { transform: "translateY(-4px)" }, { transform: "translateY(0)" }],
    { duration: 450, easing: "ease-out" },
  );
}

async function save() {
  if (saving) return;
  if (uploading.size > 0) {
    toast("画像を送っています。終わってから保存してください", true);
    return;
  }
  checking = true;
  const result = check();
  // 閉じた「進行の設定」の中の誤りも見えるように開く
  if (errors.some((error) => PROGRESS_PATHS.includes(error.path)) && !progressOpen) {
    progressOpen = true;
    render();
  }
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
      nudgeBlocked();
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
    banner("csv", null);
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
      // 編集のモーダルを開いている間も気付けるように、中にも同じ帯を出す
      for (const id of ["live-alert", "q-dialog-alert"]) {
        element(id).hidden = text === null;
        element(id).querySelector("span")!.textContent = text ?? "";
      }
    },
    // 保存したキーは消さない。同じキーで開いている司会用画面のタブも消すので、
    // 二重に消すと別に保存した管理キーまで失う
    onUnauthorized: () => {
      element("live-alert").hidden = element("q-dialog-alert").hidden = true;
      showRejected();
      toast("アクセスキーが変わりました。司会用画面で入り直してください", true);
    },
  });
  addEventListener("online", () => connection.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") connection.wake();
  });
}

/** 問題と設定の画面を、読み込み直さずに切り替える */
function setPart(next: EditorPart) {
  const to = partFor(next);
  if (to === part) return;
  part = to;
  history.pushState(null, "", `?event=${eventId}&part=${to}`);
  render();
  scrollTo({ top: 0 });
}

function showMenu() {
  setupMenu();
  const urls: Record<string, string> = {
    live: adminUrl,
    players: `${adminUrl}#players`,
    questions: `/admin/config?event=${eventId}&part=questions`,
    settings: `${adminUrl}#settings`,
    results: `${adminUrl}#results`,
  };
  for (const item of document.querySelectorAll<HTMLAnchorElement>("#menu a[data-view]")) {
    item.href = urls[item.dataset.view!]!;
  }
  document.querySelector('#menu a[data-view="questions"]')!.addEventListener("click", (event) => {
    const click = event as MouseEvent;
    if (!draft || click.ctrlKey || click.metaKey || click.shiftKey) return;
    event.preventDefault();
    if (part === "all") goTo("questions");
    else setPart("questions");
  });
  addEventListener("popstate", () => {
    if (!draft) return;
    part = partFor(partOf(location.search));
    editing = null;
    render();
  });
  element<HTMLAnchorElement>("crumb-back").href = urls.settings!;
  element<HTMLAnchorElement>("screen-link").href = `/screen/?event=${eventId}`;
  for (const id of ["live-alert", "q-dialog-alert"]) element<HTMLAnchorElement>(id).href = adminUrl;
}

function show(next: Draft) {
  draft = next;
  editing = null;
  withImages.clear();
  part = partFor(partOf(location.search));
  element("save-bar").hidden = false;
  element("outline-box").hidden = false;
  render();
  persist();
  if (location.hash === "#progress" && part !== "questions") goTo("progress");
}

function restoredBanner() {
  banner(
    "draft",
    "info",
    node("b", "", "保存していない入力を復元しました"),
    " ",
    button("保存済みの内容に戻す", "text-link", async () => {
      if (!(await ask("保存済みの内容に戻す", "保存していない入力は消えます。", "戻す"))) return;
      banner("csv", null);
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
  element("menu-event-id").textContent = eventId;
  showMenu();
  // 読み込み失敗や下書きの競合では欄を描かないので、見出しとパンくずは開いた時点で出す
  part = partOf(location.search);
  showPart();
  setupDialog();
  watchLive();
  element("save").addEventListener("click", () => void save());
  // Enterで画面が再読み込みされないようにする
  element("form").addEventListener("submit", (event) => event.preventDefault());
  addEventListener("beforeunload", (event) => {
    if (draft && dirty() && !kept) event.preventDefault();
  });
  void load();
  void checkAi();
}
