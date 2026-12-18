/** 司会用画面の「参加者」。全員の回答の正誤と、正解率・回答率の一覧。 */
import type { AdminState, PlayersResult } from "../../shared/protocol.js";
import { choiceSymbols } from "../common/choices.js";
import { decodePicks } from "../../shared/picks.js";
import { formatSeconds } from "../common/seconds.js";
import {
  percent,
  playerRows,
  playersKey,
  selectRows,
  totals,
  type Mark,
  type PlayerRow,
  type PlayerSort,
} from "./players-model.js";

/** 読み直す間隔の下限。登録が続く間に、参加者が増えるたびには読まない */
const MIN_INTERVAL_MS = 3000;

const MARKS: Record<Mark, { className: string; symbol: string; label: string }> = {
  correct: { className: "o", symbol: "○", label: "正解" },
  wrong: { className: "x", symbol: "×", label: "不正解" },
  none: { className: "n", symbol: "−", label: "未回答" },
};

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

/** 参加者が入力した名前を扱うので、`innerHTML`は使わない */
function node(tag: string, className = "", ...children: (Node | string)[]): HTMLElement {
  const created = document.createElement(tag);
  if (className) created.className = className;
  created.append(...children);
  return created;
}

const mark = (kind: Mark) => node("span", `m ${MARKS[kind].className}`, MARKS[kind].symbol);

/** 狭い画面では見出しの行が無いので、値の前に項目名を出す */
const cell = (className: string, label: string, ...children: (Node | string)[]) =>
  node("span", className, node("span", "p-label", label), ...children);

export function setupPlayers(options: {
  load: () => Promise<Response>;
  eventId: () => string;
}) {
  let data: PlayersResult | null = null;
  let rows: PlayerRow[] = [];
  /** 開いている行（登録順の番号） */
  const opened = new Set<number>();
  /** 今の状態の鍵と、読み込みを始めた時点の鍵 */
  let wanted = "";
  let loaded: string | null = null;
  let loadedAt = 0;
  let loading = false;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 大会を切り替えた後に届いた返事は捨てる */
  let generation = 0;

  const search = element<HTMLInputElement>("players-search");
  const sort = element<HTMLSelectElement>("players-sort");

  function detail(row: PlayerRow): HTMLElement {
    return node(
      "ul",
      "p-detail",
      ...data!.questions.map((question, index) => {
        const choice = row.choices[index] ?? null;
        const time = row.times?.[index] ?? null;
        const kind = row.marks[index]!;
        const said = node("span", "p-said");
        if (choice === null) said.append(MARKS.none.label);
        else {
          const { symbols, marksOnly } = choiceSymbols(question.choices, question.images);
          if (question.pick) {
            // 複数選択は「1・3」、順番選択は「2→4→1→3」（#248）
            decodePicks(choice).forEach((number, at) => {
              if (at > 0) said.append(question.pick!.kind === "order" ? "→" : "・");
              said.append(node("span", `mark k${number}`, symbols[number - 1] ?? String(number)));
            });
          } else {
            said.append(node("span", `mark k${choice}`, symbols[choice - 1]!));
            if (!marksOnly) said.append(question.choices[choice - 1] ?? "");
          }
        }
        const result = mark(kind);
        result.setAttribute("role", "img");
        result.setAttribute("aria-label", MARKS[kind].label);
        return node(
          "li",
          "",
          result,
          node("span", "p-number", `第${question.number}問`),
          node("span", "p-text", question.text),
          said,
          // 古いサーバーは回答時間を返さない。記録の無い回答は「−」
          ...(row.times ? [node("span", "p-seconds", time === null ? "−" : formatSeconds(time))] : []),
        );
      }),
    );
  }

  function item(row: PlayerRow): HTMLElement {
    const total = data!.questions.length;
    const marks = node("span", "p-marks", ...row.marks.map(mark));
    // 正誤の内訳は、率と開いた中身で読み上げる
    marks.setAttribute("aria-hidden", "true");
    const button = node(
      "button",
      "player-row",
      node("span", "p-rank", row.rank === null ? "—" : `${row.rank}位`),
      node("span", "p-name", row.nickname),
      node("span", "p-team", row.teamName ?? ""),
      node("span", "p-score", `${row.score}点`),
      cell("p-correct", "正解率", node("b", "", percent(row.correct, row.answered)), node("small", "", `${row.correct} / ${row.answered}`)),
      cell("p-answered", "回答率", node("b", "", percent(row.answered, total)), node("small", "", `${row.answered} / ${total}`)),
      cell(
        "p-time",
        "回答時間",
        node("b", "", row.time === undefined || row.correct === 0 ? "—" : formatSeconds(row.time)),
        node("small", "", `正解した${row.correct}問`),
      ),
      marks,
    ) as HTMLButtonElement;
    button.type = "button";
    const li = node("li", "", button);
    const show = (open: boolean) => {
      button.setAttribute("aria-expanded", String(open));
      li.querySelector(".p-detail")?.remove();
      if (open && total > 0) li.append(detail(row));
    };
    button.addEventListener("click", () => {
      const open = !opened.has(row.no);
      if (open) opened.add(row.no);
      else opened.delete(row.no);
      show(open);
    });
    show(opened.has(row.no));
    return li;
  }

  function render() {
    const total = data?.questions.length ?? 0;
    const all = totals(rows, total);
    element("players-count").textContent = data ? `${rows.length}人` : "—";
    element("players-revealed").textContent = data ? `${total}問` : "—";
    element("players-correct").textContent = all.correct;
    element("players-answered").textContent = all.answered;

    const shown = data ? selectRows(rows, search.value, sort.value as PlayerSort) : [];
    element("players-message").textContent = failed
      ? "読み込めませんでした。"
      : !data
        ? "読み込んでいます…"
        : rows.length === 0
          ? "参加者はまだいません。"
          : shown.length === 0
            ? "当てはまる参加者はいません。"
            : total === 0
              ? "正解を発表すると、正誤と率が出ます。"
              : "";
    element("players-retry").hidden = !failed;
    const table = element("players-table");
    table.hidden = shown.length === 0;
    table.classList.toggle("no-teams", !rows.some((row) => row.teamName !== null));
    // 描き直しても、キーボードで選んでいた行に戻れるようにする
    const list = element("players-list");
    const focused = [...list.children].find((li) => li.contains(document.activeElement));
    const no = (focused as HTMLElement | undefined)?.dataset.no;
    list.replaceChildren(
      ...shown.map((row) => {
        const li = item(row);
        li.dataset.no = String(row.no);
        return li;
      }),
    );
    if (no) list.querySelector<HTMLElement>(`li[data-no="${no}"] button`)?.focus({ preventScroll: true });
  }

  async function load() {
    clearTimeout(timer);
    timer = undefined;
    // 待っている間に大会を閉じた
    if (!options.eventId()) return;
    const started = generation;
    const key = wanted;
    loading = true;
    loaded = key;
    loadedAt = Date.now();
    try {
      const response = await options.load();
      if (!response.ok) throw new Error(String(response.status));
      const result = (await response.json()) as PlayersResult;
      if (started !== generation) return;
      data = result;
      rows = playerRows(result);
      failed = false;
    } catch {
      if (started !== generation) return;
      failed = true;
    }
    loading = false;
    render();
    // 読んでいる間に変わっていたら、もう一度読む
    if (!failed && wanted !== key) schedule();
  }

  function schedule() {
    if (loading || timer !== undefined || !options.eventId()) return;
    timer = setTimeout(() => void load(), Math.max(0, loadedAt + MIN_INTERVAL_MS - Date.now()));
  }

  /** 次の`update`で、間を空けずに読み直す */
  function refresh() {
    loaded = null;
    loadedAt = 0;
    clearTimeout(timer);
    timer = undefined;
    failed = false;
    render();
  }

  search.addEventListener("input", render);
  sort.addEventListener("change", render);
  element("players-retry").addEventListener("click", () => {
    refresh();
    schedule();
  });

  return {
    refresh,
    /** 「参加者」を開いている間に、状態が届くたびに呼ぶ */
    update(state: AdminState) {
      wanted = playersKey(state);
      if (wanted !== loaded) schedule();
    },
    /** 別の大会を開くときに、前の大会の内容を消す */
    reset() {
      generation += 1;
      data = null;
      rows = [];
      loading = false;
      opened.clear();
      search.value = "";
      refresh();
      element("players-list").replaceChildren();
    },
  };
}
