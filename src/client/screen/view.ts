/**
 * スクリーン画面の描画。1920×1080の舞台に組み、表示する大きさに合わせて拡大縮小する。
 *
 * 同じ状態は何度も届く（参加者が再接続するたびに配られる）ため、画面の組み直しと演出は
 * `sceneKey`が変わったときだけ行い、それ以外は数字だけを書き換える。
 */
import { nextDeadline } from "../common/sound-model.js";
import type { PickRule, ScreenState } from "../../shared/protocol.js";
import { choiceSymbols, pickGuide } from "../common/choices.js";
import { decodePicks } from "../../shared/picks.js";
import { introText } from "../common/intro.js";
import { imageUrl as eventImageUrl, picture, preloadPictures } from "../common/picture.js";
import { formatTotalSeconds } from "../common/seconds.js";
import {
  comboSlots,
  cutCondition,
  pickLabel,
  formatScore,
  isVerticalQuestion,
  joinUrl,
  TEAMS_PER_PAGE,
  paginate,
  RANKING_ROWS,
  teamQrLayout,
  tiebreakColumns,
  tiebreakTargets,
  timerSegments,
  timerView,
  verticalRuns,
} from "./logic.js";

/** `/vendor/qrcode.js`（qrcode-generator）が定義する */
declare const qrcode: (
  typeNumber: 0,
  level: "M",
) => {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, column: number): boolean;
};

/** ランキングやチームのQRコードが1画面に入らないときに、次の組へ切り替える間隔 */
const RANKING_PAGE_MS = 8000;
/** 順番選択の正解発表で、並べ替える前の選択肢が消えるまでの時間（screen.cssの`.clearing`と揃える） */
const ORDER_CLEAR_MS = 350;

type Child = Node | string | null;

function h(tag: string, className = "", ...children: Child[]): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children.filter((child) => child !== null));
  return node;
}

function qrCode(url: string, size: number): SVGSVGElement {
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < count; row++) {
    for (let column = 0; column < count; column++) {
      if (qr.isDark(row, column)) path += `M${column} ${row}h1v1h-1z`;
    }
  }
  const svg = (name: string, attributes: Record<string, string | number>) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    return node;
  };
  // 読み取りには、周りに4マス分の白い余白が要る
  const margin = 4;
  const root = svg("svg", {
    class: "qr",
    width: size,
    height: size,
    viewBox: `${-margin} ${-margin} ${count + margin * 2} ${count + margin * 2}`,
    "shape-rendering": "crispEdges",
    role: "img",
    "aria-label": url,
  }) as SVGSVGElement;
  root.append(
    svg("rect", {
      x: -margin,
      y: -margin,
      width: count + margin * 2,
      height: count + margin * 2,
      fill: "#fff",
    }),
    svg("path", { d: path, fill: "#000" }),
  );
  return root;
}

/** 長い文章は、枠に収まるまで文字を小さくする。DOMに置いた後で呼ぶ */
function fitText(root: HTMLElement) {
  for (const box of Array.from(root.querySelectorAll<HTMLElement>("[data-fit]"))) {
    box.style.fontSize = "";
    let size = parseFloat(getComputedStyle(box).fontSize);
    const min = Number(box.dataset.fit);
    while (
      size > min &&
      (box.scrollHeight > box.clientHeight + 1 || box.scrollWidth > box.clientWidth + 1)
    ) {
      size -= 2;
      box.style.fontSize = `${size}px`;
    }
  }
}

/** 枠の高さを固定して中央に置き、はみ出す分は`fitText`で縮める */
const fitted = (className: string, text: string, min: number) => {
  const box = h("div", `fit ${className}`, h("span", "", text));
  box.dataset.fit = String(min);
  return box;
};

export interface ScreenView {
  render(state: ScreenState): void;
  /** 接続の状態。切れている間は、最後の画面のまま小さく表示する */
  setReconnecting(reconnecting: boolean): void;
  /** 次の`render`で、画面と演出を最初から作り直す */
  reset(): void;
}

export function createScreen(
  viewport: HTMLElement,
  {
    eventId,
    origin,
    imageUrl = (imageId) => eventImageUrl(eventId, imageId),
    still = false,
  }: {
    eventId: string;
    origin: string;
    imageUrl?: (imageId: string) => string;
    /** 残り時間を進めず、届いた値のまま出す（司会画面の「次の画面」） */
    still?: boolean;
  },
): ScreenView {
  const stage = h("div", "stage");
  const scene = h("main", "scene", h("div", "center", h("p", "lead", "接続中…")));
  const lost = h("p", "lost", "● 再接続中…");
  lost.hidden = true;
  lost.setAttribute("role", "status");
  stage.append(scene, lost);
  viewport.append(stage);

  const resize = () => {
    const scale = Math.min(viewport.clientWidth / 1920, viewport.clientHeight / 1080);
    stage.style.setProperty("--scale", String(scale));
  };
  new ResizeObserver(resize).observe(viewport);
  resize();

  let sceneKey = "";
  /** 同じ画面のまま、届いた状態の数字だけを書き換える */
  let update: (state: ScreenState) => void = () => {};
  let timers: ReturnType<typeof setTimeout>[] = [];
  let intervals: ReturnType<typeof setInterval>[] = [];
  /** 毎フレームの描画を止める関数 */
  let frames: (() => void)[] = [];

  const count = (label: string, value: HTMLElement, unit: string) =>
    h("p", "count", label, value, unit);

  function header(state: ScreenState, answers: HTMLElement): HTMLElement {
    const question = state.question!;
    return h(
      "header",
      "qhead",
      h("span", "chip", `第${question.number}問`),
      h("span", "", `全${question.total}問`),
      question.points > 1 ? h("span", "points", `${question.points}点問題`) : null,
      typeChip(question.pick),
      answers,
    );
  }

  /** 複数選択・順番選択の答え方の札 */
  const typeChip = (rule: PickRule | undefined) =>
    rule ? h("span", rule.kind === "order" ? "type order" : "type", pickLabel(rule)) : null;

  /**
   * 右の問題パネルと残り時間。短い問題文はパネルに縦書きし、長い問題文は左の`wide`に横書きする
   */
  function questionPanel(text: string, timer: HTMLElement) {
    const vertical = isVerticalQuestion(text);
    const box = h(
      "div",
      "q-box",
      h(
        "span",
        "",
        ...(vertical
          ? verticalRuns(text).map((run) => (run.upright ? h("span", "upright", run.text) : run.text))
          : ["左の問題に答えてね"]),
      ),
    );
    box.dataset.fit = "28";
    return {
      side: h("div", "side", h("p", "q-mark", "Q"), box, timer),
      wide: vertical ? null : fitted("q-wide", text, 24),
    };
  }

  /**
   * 正解を強調する時を待つ。返した関数に、届いた状態の「残り」を渡す。
   * `null`（司会の操作待ち）の間は何もせず、残りが決まってから一度だけ`apply`を呼ぶ
   */
  function highlighter(apply: () => void) {
    let scheduled = false;
    return (ms: number | null) => {
      if (scheduled || ms === null) return;
      scheduled = true;
      if (ms > 0) timers.push(setTimeout(apply, ms));
      else apply();
    };
  }

  /** チームのカードを1画面`TEAMS_PER_PAGE`個ずつ切り替えて出す。2画面以上ならページ番号を返す */
  function teamPages(grid: HTMLElement, cards: HTMLElement[]): HTMLElement | null {
    const pages = paginate(cards, TEAMS_PER_PAGE);
    const pageNumber = h("p", "team-page");
    let page = 0;
    const show = () => {
      grid.replaceChildren(...(pages[page] ?? []));
      pageNumber.textContent = `${page + 1} / ${pages.length}`;
    };
    show();
    if (pages.length <= 1) return null;
    intervals.push(
      setInterval(() => {
        page = (page + 1) % pages.length;
        show();
        // 表示していない間は大きさを測れないので、出すたびに合わせる
        fitText(grid);
      }, RANKING_PAGE_MS),
    );
    return pageNumber;
  }

  function idle(state: ScreenState) {
    const participants = h("b");
    /** チームごとの参加人数（QRコードを出さないチーム戦だけ） */
    const teamCounts: HTMLElement[] = [];
    update = (next) => {
      participants.textContent = String(next.participantCount);
      teamCounts.forEach((value, index) => (value.textContent = String(next.teamCounts[index] ?? 0)));
    };
    if (!state.configured) {
      const message = state.ended ? "この大会は終了しました" : "準備中です";
      return [h("div", "center", h("p", "lead", message))];
    }

    const counter = count("参加者", participants, "人");
    const isTeam = state.mode === "team";

    // QRコードは紙で配る。会場では集まり具合だけを見せる
    if (!state.screenQr) {
      const message = h("p", "lead", "お手元のQRコードから参加してください");
      if (!isTeam) {
        return [fitted("title", state.title, 56), h("div", "center", message, counter)];
      }
      const layout = teamQrLayout(state.teams.length);
      const grid = h("div", "teams team-counts");
      grid.style.gridTemplateColumns = `repeat(${layout.columns}, minmax(0, 1fr))`;
      const cards = state.teams.map((team) => {
        const value = h("b");
        teamCounts.push(value);
        const card = h("div", "team", fitted("team-name", team.name, 20), h("p", "team-count", value, "人"));
        card.style.borderColor = team.color;
        return card;
      });
      const pageNumber = teamPages(grid, cards);
      return [
        fitted("title small", state.title, 40),
        h("div", "team-lead", message, counter, pageNumber),
        grid,
      ];
    }

    // 個人戦と、共通のQRコードでチームを選ぶチーム戦は、QRコード1つ
    if (!isTeam || state.teamJoin === "select") {
      const url = joinUrl(origin, eventId, null);
      // チームが多いと名札で埋まるので、1画面に入る数までにする
      const chips =
        isTeam && state.teams.length <= TEAMS_PER_PAGE
          ? h(
              "div",
              "chips",
              ...state.teams.map((team) => {
                const chip = h("span", "", team.name);
                chip.style.borderColor = team.color;
                return chip;
              }),
            )
          : null;
      return [
        h(
          "div",
          "center",
          fitted("title", state.title, 56),
          h(
            "div",
            "join",
            qrCode(url, 520),
            h(
              "div",
              "join-text",
              h("p", "lead", isTeam ? "スマホで読み取って、自分のチームを選んで参加" : "スマホで読み取って参加"),
              chips,
              counter,
            ),
          ),
        ),
      ];
    }

    const layout = teamQrLayout(state.teams.length);
    const grid = h("div", "teams");
    grid.style.gridTemplateColumns = `repeat(${layout.columns}, minmax(0, 1fr))`;
    const cards = state.teams.map((team) => {
      const url = joinUrl(origin, eventId, team.code);
      const card = h(
        "div",
        "team",
        fitted("team-name", team.name, 20),
        qrCode(url, layout.size),
      );
      card.style.borderColor = team.color;
      return card;
    });
    const pageNumber = teamPages(grid, cards);
    return [
      fitted("title small", state.title, 40),
      h(
        "div",
        "team-lead",
        h("p", "lead", "自分のチームのQRコードを読み取って参加"),
        counter,
        pageNumber,
      ),
      grid,
    ];
  }

  /** 操作説明（遊び方）。待機中に司会が映す */
  function intro(state: ScreenState) {
    const text = introText(state.intro!);
    const participants = h("b");
    update = (next) => {
      participants.textContent = String(next.participantCount);
    };
    // 待機画面にQRコードを1つ出せる大会だけ、ここにも出す（チームごとのQRコードは1つにできない）
    const qr =
      state.screenQr && (state.mode !== "team" || state.teamJoin === "select")
        ? h(
            "div",
            "intro-join",
            h("p", "", "参加はこちら"),
            qrCode(joinUrl(origin, eventId, null), 380),
            h("small", "", "スマホで読み取って参加"),
          )
        : null;
    const steps = text.steps.map((step, index) =>
      h(
        "div",
        "intro-step",
        h("span", "intro-no", String(index + 1)),
        h("h2", "", step.title),
        h("p", "", step.strong ? h("b", "", step.strong) : null, step.text),
        step.buttons
          ? h("div", "intro-buttons", ...["1", "2", "3", "4"].map((number, i) => h("span", `c${i + 1}`, number)))
          : null,
      ),
    );
    return [
      h("header", "head", h("span", "no", "遊び方"), h("span", "event", state.title)),
      h("h1", "intro-title", "まもなくクイズが始まります"),
      h("div", "intro-body", h("div", "intro-steps", ...steps), qr),
      h(
        "footer",
        "intro-foot",
        text.next ? h("span", "intro-next", h("b", "", "▶ "), text.next) : null,
        h("span", "intro-count", "参加", participants, "人"),
      ),
    ];
  }

  /** 足切りの結果。名前は出さず、人数と通過の条件だけを出す */
  function cut(state: ScreenState) {
    const view = state.cut!;
    update = () => {};
    const box = (className: string, label: string, value: number) =>
      h("div", className, h("p", "", label), h("b", "", String(value), h("i", "", "人")));
    return [
      h(
        "div",
        "center cut",
        h("h1", "cut-title", `✂ 第${view.section}回の足切り`),
        h("p", "cut-rule", cutCondition(view)),
        h("div", "cut-cols", box("cut-box", "勝ち残り", view.survivors), box("cut-box out", "脱落", view.eliminated)),
        h("p", "cut-foot", "次の問題からは ", h("b", "", `${view.survivors}人`), " で続けます"),
      ),
    ];
  }

  /** 残り時間の輪の1周分。12時の位置から時計回りに、同じ長さの弧を並べる */
  function ring(className: string, count: number) {
    const svg = (name: string, attributes: Record<string, string | number>) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", name);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
      return node;
    };
    const radius = 162;
    const around = 2 * Math.PI * radius;
    const gap = count === 1 ? 0 : 7;
    const length = around / count - gap;
    const arcs = Array.from({ length: count }, (_, index) =>
      svg("circle", {
        cx: 180,
        cy: 180,
        r: radius,
        "stroke-dasharray": `${length} ${around - length}`,
        transform: `rotate(${(360 / count) * index - 90 + (180 * gap) / around} 180 180)`,
      }),
    );
    const root = svg("svg", { class: className, viewBox: "0 0 360 360" });
    root.append(...arcs);
    return { root, arcs };
  }

  /** 残り時間の輪。`sync`には、届いた状態の「残り」を渡す */
  function clock(seconds: number) {
    const { count } = timerSegments(seconds);
    // Safariは弧ごとの光を描けないため、点いている分を別の`svg`に重ねて全体を光らせる
    const base = ring("base", count);
    const light = ring("light", count);
    const number = h("b");
    const timer = h("div", seconds >= 100 ? "timer long" : "timer", base.root, light.root, number);
    let deadline: number | null = null;
    let shown = -1;
    let held = 0;
    const tick = () => {
      const { number: left, lit, low } = timerView(still ? held : (deadline ?? 0) - performance.now(), seconds);
      if (left === shown) return;
      shown = left;
      number.textContent = String(left);
      timer.classList.toggle("low", low);
      light.arcs.forEach((arc, index) => arc.classList.toggle("off", index >= lit));
    };

    // 効果音と揃うように、数字は変わる瞬間のフレームで書き換える
    let frame = requestAnimationFrame(function loop() {
      tick();
      frame = requestAnimationFrame(loop);
    });
    frames.push(() => cancelAnimationFrame(frame));
    return {
      element: h("div", "clock", timer),
      // 届いた「残り」で合わせ直す（端末の時計には頼らない）。通信の揺れの分は、効果音と同じく追わない
      sync(remainingMs: number) {
        held = remainingMs;
        deadline = nextDeadline(deadline, remainingMs, performance.now());
        tick();
      },
    };
  }

  /** 選択肢の画像の枠。画像の無い選択肢は、同じ大きさの空きにする */
  const choicePicture = (id: string | null | undefined, alt: string) =>
    id ? picture(imageUrl(id), alt) : h("span", "picture none");

  /** 出題中・締め切り・正解発表は同じ画面。組み直さずに、人数と正解を足していく */
  function question(state: ScreenState) {
    const view = state.question!;
    const { symbols, marksOnly } = choiceSymbols(view.choices, view.images);
    const timer = clock(view.seconds);

    const answered = h("b");
    const total = h("span");

    // 人数の箱と解説の枠は、出題のときから見えないまま場所を空ける（出すときに選択肢を動かさない）
    const unit = state.sharedAnswer ? "チーム" : "人";
    const counted = view.choices.map(() => h("b", "", "0"));
    const people = counted.map((value) => h("p", "people", value, unit));

    const cards = view.choices.map((choice, index) => {
      // 画像のある問題は、画像の左上に番号、下に文字を重ねる
      const text = marksOnly || (view.images && choice === "") ? null : fitted("choice-text", choice, 24);
      return h(
        "div",
        `choice c${index + 1}`,
        view.images ? choicePicture(view.images[index], choice) : null,
        h("span", "symbol", symbols[index]!),
        text,
        people[index]!,
      );
    });
    const choices = h(
      "div",
      view.images ? "choices pictures" : marksOnly ? "choices marks" : "choices",
      ...cards,
    );
    const panel = questionPanel(view.text, timer.element);
    const main = h("div", panel.wide ? "q-main compact" : "q-main");

    /** 解説の枠。文章は人数と一緒に入れ、正解の強調と同時に見せる */
    const note = fitted("note", "", 24);
    const rule = view.pick;
    const answers = header(state, h("p", "answers", "回答", answered, total));
    /** 複数選択・順番選択の、組み合わせ（並び）ごとの人数の板 */
    const combos = h("div", "combo-rows");
    /** 順番選択で、各選択肢の左に出す「何番目か」の札 */
    const orderBadges = cards.map(() => h("span", "order-badge unknown", h("b", "", "?")));
    let orderApplied = 0;
    main.append(...[answers, panel.wide, choices].filter((child) => child !== null));
    if (view.hasNote) main.append(note);
    let shown = false;
    const showCounts = (reveal: NonNullable<ScreenState["reveal"]>) => {
      if (shown) return;
      shown = true;
      counted.forEach((value, index) => (value.textContent = String(reveal.counts[index] ?? 0)));
      people.forEach((box, index) => {
        box.classList.add("shown");
        // 順番選択は、司会がその位置を出すまで人数を出さない
        if (rule?.kind === "order") {
          box.classList.add("hold");
          cards[index]!.prepend(orderBadges[index]!);
        }
      });
      if (rule) {
        main.classList.add("combo");
        const section = h(
          "section",
          "combos",
          h("h3", "", rule.kind === "order" ? "並びごとの人数" : "組み合わせごとの人数", h("small", "", `回答 ${(reveal.combos ?? []).reduce((sum, { count }) => sum + count, 0) + (reveal.others?.count ?? 0)}${unit}`)),
          combos,
        );
        // 解説の枠が既にあるときは、その手前に入れる
        if (note.isConnected) note.before(section);
        else main.append(section);
        drawCombos(reveal, false);
      }
      writeNote(reveal);
      // 人数と解説の分だけ、選択肢と問題文の枠が小さくなる
      fitText(main);
    };
    /** 解説の文章を書く。順番選択では全部出した後に届くので、更新のたびに呼ぶ */
    const writeNote = (reveal: NonNullable<ScreenState["reveal"]>) => {
      if (!reveal.note) return;
      const text = `解説　${reveal.note}`;
      if (note.firstElementChild!.textContent === text && note.isConnected) return;
      note.firstElementChild!.textContent = text;
      // 出題の後に解説が足された場合だけ、ここで枠を足す
      if (!note.isConnected) main.append(note);
      fitText(main);
    };
    const drawCombos = (reveal: NonNullable<ScreenState["reveal"]>, highlighted: boolean) => {
      const most = Math.max(1, ...(reveal.combos ?? []).map(({ count }) => count));
      combos.replaceChildren(
        ...comboSlots(reveal, highlighted).map((slot) => {
          if (slot.kind === "others") {
            return h("div", "combo-row other", h("span", "rank", ""), h("span", "picks", `その他 ${slot.kinds}通り`), h("b", "", String(slot.count), h("small", "", unit)));
          }
          const bar = h("i");
          bar.style.width = `${(slot.count / most) * 100}%`;
          const picks = decodePicks(slot.code);
          return h(
            "div",
            slot.right ? "combo-row right" : "combo-row",
            bar,
            h("span", "rank", slot.rank === null ? "" : String(slot.rank)),
            h(
              "span",
              "picks",
              ...picks.flatMap((pick, index) => [
                ...(index > 0 && rule?.kind === "order" ? [h("em", "", "→")] : []),
                h("span", `c${pick}`, symbols[pick - 1]!),
              ]),
            ),
            h("b", "", String(slot.count), h("small", "", unit)),
          );
        }),
      );
    };
    /** 順番選択の「1番目〜」の空き枠。最初の位置を出すときに、4枚と入れ替える */
    const slots = cards.map((_, position) =>
      h("div", "choice slot", h("span", "order-badge unknown", h("b", "", String(position + 1)), "番目")),
    );
    /** 並べ替える前の画面を出したか。開き直して途中から出すときは、動きを付けない */
    let sawUnsorted = false;
    let sorting: "none" | "clearing" | "sorted" = "none";
    /** 出した位置の選択肢を、上から順（画像は左から順）の枠に入れる */
    const placeCards = (animate: boolean) => {
      const correct = decodePicks(last!.answer);
      const shown = Math.min(last!.shown ?? 0, correct.length);
      for (; orderApplied < shown; orderApplied++) {
        const index = correct[orderApplied]! - 1;
        const card = cards[index];
        if (!card) continue;
        orderBadges[index]!.className = "order-badge";
        orderBadges[index]!.replaceChildren(h("b", "", String(orderApplied + 1)), "番目");
        card.classList.add("right", "lit");
        if (animate) card.classList.add("enter");
        card.querySelector(".people")?.classList.remove("hold");
        slots[orderApplied]!.replaceWith(card);
      }
      fitText(choices);
    };
    /** 順番選択で、司会が出した位置までを並べる。最初は元の4枚を一度消してから並べる */
    const showOrder = (reveal: NonNullable<ScreenState["reveal"]>) => {
      if (!reveal.shown) {
        sawUnsorted = true;
        return;
      }
      const animate = !still && sawUnsorted;
      if (sorting === "sorted") placeCards(animate);
      if (sorting !== "none") return;
      sorting = "clearing";
      const sort = () => {
        sorting = "sorted";
        choices.classList.remove("clearing");
        choices.replaceChildren(...slots);
        placeCards(animate);
      };
      if (!animate) return sort();
      choices.classList.add("clearing");
      timers.push(setTimeout(sort, ORDER_CLEAR_MS));
    };
    let answer = 0;
    let exact = 0;
    let last: NonNullable<ScreenState["reveal"]> | null = null;
    const highlight = highlighter(() => {
      choices.classList.add("answered");
      if (rule?.kind === "order") choices.classList.add("order");
      for (const pick of decodePicks(answer)) cards[pick - 1]?.classList.add("right");
      // 出題の後に解説が消された場合は、空の枠を見せない
      if (note.textContent) note.classList.add("shown");
      if (rule && last) {
        drawCombos(last, true);
        // 回答数の札を、正解の人数に替える
        answers.querySelector(".answers")?.replaceWith(
          h("p", "exact", rule.kind === "order" ? "完全正解" : "全部正解", h("b", "", String(exact)), unit),
        );
      }
    });

    update = (next) => {
      timer.sync(next.question?.remainingMs ?? 0);
      answered.textContent = String(next.answeredCount);
      total.textContent = `／ ${next.answerTargets}${next.sharedAnswer ? "チーム" : "人"}`;
      if (next.reveal) {
        answer = next.reveal.answer;
        exact = next.reveal.exact ?? 0;
        last = next.reveal;
        showCounts(next.reveal);
        writeNote(next.reveal);
        if (rule?.kind === "order") {
          // 途中は出した位置の人数だけが届くので、位置が出るたびに書き直す
          counted.forEach((value, index) => (value.textContent = String(next.reveal!.counts[index] ?? 0)));
          showOrder(next.reveal);
        }
        highlight(next.reveal.highlightInMs);
      }
    };

    return [h("div", "onair", main, panel.side)];
  }

  /** 先出し中に出す、複数選択・順番選択の答え方の案内 */
  function pickBand(rule: PickRule) {
    const { title, how } = pickGuide(rule);
    return h("div", "pick-band", h("b", "", title), h("p", "", how));
  }

  /** 問題文と回答時間だけの画面。選択肢は出さず、画像だけ読み込んでおく */
  function standby(state: ScreenState) {
    const view = state.standby!;
    update = () => {};
    preloadPictures((view.images ?? []).flatMap((id) => (id ? [imageUrl(id)] : [])));
    const { count } = timerSegments(view.seconds);
    const timer = h(
      "div",
      view.seconds >= 100 ? "timer long" : "timer",
      ring("base", count).root,
      ring("light", count).root,
      h("b", "", String(view.seconds)),
    );
    const panel = questionPanel(view.text, h("div", "clock", timer));
    return [
      h(
        "div",
        "onair",
        h(
          "div",
          panel.wide ? "q-main compact" : "q-main",
          h(
            "header",
            "qhead",
            h("span", "chip", `第${view.number}問`),
            h("span", "", `全${view.total}問`),
            view.points > 1 ? h("span", "points", `${view.points}点問題`) : null,
            typeChip(view.pick),
          ),
          panel.wide,
          view.pick ? pickBand(view.pick) : null,
          h(
            "div",
            "standby",
            h("p", "", "制限時間"),
            h("b", "", `${view.seconds}秒`),
          ),
        ),
        panel.side,
      ),
    ];
  }

  function ranking(state: ScreenState) {
    const view = state.ranking!;
    update = () => {};
    const heading = h(
      "h1",
      "ranking-title",
      "ランキング",
      h("span", view.final ? "tag final" : "tag", view.final ? "最終結果" : "途中経過"),
    );
    // 1チーム1回答は個人の順位が無く、チームだけを出す
    if (view.entries.length === 0 && !(state.sharedAnswer && view.teams?.length)) {
      return [heading, h("div", "center", h("p", "lead", "集計中です"))];
    }

    const people = view.entries.map((entry) =>
      h(
        "li",
        entry.rank === 1 ? "row first" : "row",
        h("span", "rank", String(entry.rank)),
        h("span", "name", entry.nickname),
        view.teams && entry.teamName ? h("span", "of", entry.teamName) : null,
        entry.eliminated ? h("span", "of", "脱落") : null,
        h("span", "score", `${formatScore(entry.score)}点`),
        // 正解した問題の回答時間の合計。並び順は点数のまま（設定でオンの大会だけ）
        state.showAnswerTime && entry.time !== undefined ? h("span", "time", formatTotalSeconds(entry.time, entry.correct)) : null,
      ),
    );
    const teams = view.teams?.map((team) => {
      const row = h(
        "li",
        "row team-row",
        h("span", "rank", String(team.rank)),
        h("span", "name", team.name),
        h("span", "score", `${formatScore(team.score)}点`),
      );
      row.style.setProperty("--team", team.color);
      return row;
    });

    const column = (title: string | null, rows: HTMLElement[]) =>
      h("section", "board", title ? h("h2", "", title) : null, h("ol", "", ...rows));

    /** 列ごとのページ。多いほうに合わせて切り替え、少ないほうは繰り返す */
    const columns = state.sharedAnswer && teams
      ? [0, 1].map((side) => ({
          title: null,
          pages: paginate(teams, RANKING_ROWS * 2).map((page) =>
            page.slice(side * RANKING_ROWS, (side + 1) * RANKING_ROWS),
          ),
        }))
      : teams
      ? [
          { title: "チーム", pages: paginate(teams, RANKING_ROWS) },
          { title: "個人", pages: paginate(people, RANKING_ROWS) },
        ]
      : [0, 1].map((side) => ({
          title: null,
          pages: paginate(people, RANKING_ROWS * 2).map((page) =>
            page.slice(side * RANKING_ROWS, (side + 1) * RANKING_ROWS),
          ),
        }));

    const boards = h("div", "boards");
    const total = Math.max(...columns.map((item) => item.pages.length));
    let page = 0;
    const show = () => {
      boards.replaceChildren(
        ...columns.map((item) => column(item.title, item.pages[page % item.pages.length] ?? [])),
      );
    };
    show();
    if (total > 1) {
      intervals.push(
        setInterval(() => {
          page = (page + 1) % total;
          show();
        }, RANKING_PAGE_MS),
      );
    }
    return [heading, boards];
  }

  function tiebreakHeader(label: string, note: string, state: ScreenState) {
    return h(
      "header",
      "head",
      h("span", "no", label),
      h("span", "", note),
      h("span", "event", state.title),
    );
  }

  /** 同点決勝の出題中。締め切った後も、時間が0のまま同じ画面を出す */
  function tiebreakAsking(state: ScreenState) {
    const view = state.tiebreak!;
    const targets = view.groups.reduce((sum, group) => sum + group.count, 0);
    // チーム戦はチームの同点を分ける（予想はチームで1つ）
    const team = state.mode === "team";
    const unit = team ? "チーム" : "人";
    const answered = h("b");

    const timer = clock(view.seconds);
    update = (next) => {
      timer.sync(next.tiebreak?.remainingMs ?? 0);
      answered.textContent = String(next.answeredCount);
    };
    const panel = questionPanel(view.text, timer.element);
    return [
      h(
        "div",
        "onair",
        h(
          "div",
          "q-main",
          h(
            "header",
            "qhead",
            h("span", "chip", "同点決勝"),
            h("span", "targets", `対象：${tiebreakTargets(view.groups, unit)}`),
            h("p", "answers", "回答", answered, `／ ${targets}${unit}`),
          ),
          panel.wide,
          h(
            "p",
            "tb-guide",
            team
              ? "チームで相談して、誰か1人が数値を送ってください。正解に近い順に順位が決まります"
              : "数値で予想してください。正解に近い順に順位が決まります",
          ),
        ),
        panel.side,
      ),
    ];
  }

  /** 正解と各人の予想値を、近い順に1行ずつ出す */
  function tiebreakReveal(state: ScreenState) {
    const view = state.tiebreak!;
    const { answer, groups, highlightInMs } = view.result!;
    const unit = view.unit ?? "";
    const format = (value: number) => value.toLocaleString("ja-JP", { maximumFractionDigits: 6 });
    const unitOf = state.mode === "team" ? "チーム" : "人";

    const columns = tiebreakColumns(groups).map((column) =>
      h(
        "section",
        "board",
        h("h2", "", `${column.rank}位決定`),
        h(
          "ol",
          "",
          ...column.entries.map((entry, index) => {
            const diff =
              entry.value === null ? null : Math.round(Math.abs(entry.value - answer) * 1e6) / 1e6;
            // 組で一番上の順位を目立たせる
            const best = entry.value !== null && entry.rank === column.rank;
            const row = h(
              "li",
              `${best ? "row first" : "row"}${entry.color ? " team-row" : ""}`,
              h("span", "rank", `${entry.rank}位`),
              h("span", "name", entry.nickname),
              h("span", "score", entry.value === null ? "—" : `${format(entry.value)}${unit}`),
              h("span", "diff", diff === null ? "未回答" : `差 ${format(diff)}`),
            );
            if (entry.color) row.style.setProperty("--team", entry.color);
            row.style.animationDelay = `${index * 0.8}s`;
            return row;
          }),
        ),
        column.others > 0 ? h("p", "others", `ほか${column.others}${unitOf}`) : null,
      ),
    );

    const boards = h("div", columns.length === 1 ? "boards single" : "boards");
    const pages = paginate(columns, 2);
    let page = 0;
    const show = () => boards.replaceChildren(...(pages[page] ?? []));
    const root = h(
      "div",
      "tb-result",
      fitted("tb-question", view.text, 28),
      h("p", "tb-answer", "正解", h("b", "", format(answer)), unit),
      boards,
    );

    const open = () => {
      root.classList.add("answered");
      show();
      if (pages.length > 1) {
        intervals.push(
          setInterval(() => {
            page = (page + 1) % pages.length;
            show();
          }, RANKING_PAGE_MS),
        );
      }
    };
    // 開き直した・つなぎ直したときは、残りの分だけ待つ
    const highlight = highlighter(open);
    highlight(highlightInMs);
    update = (next) => highlight(next.tiebreak?.result?.highlightInMs ?? null);
    return [tiebreakHeader("同点決勝の結果", tiebreakTargets(view.groups, unitOf), state), root];
  }

  /** この値が変わったときだけ画面を組み直す */
  function keyOf(state: ScreenState): string {
    switch (state.phase) {
      case "idle":
        if (state.intro) return JSON.stringify([
          "intro",
          state.title,
          state.intro,
          state.sharedAnswer,
          state.mode,
          state.teamJoin,
          state.screenQr,
        ]);
        if (state.cut) return JSON.stringify(["cut", state.cut]);
        if (state.standby) return JSON.stringify(["standby", state.standby]);
        return JSON.stringify([
          "idle",
          state.configured,
          state.ended,
          state.title,
          state.mode,
          state.teamJoin,
          state.screenQr,
          state.teams,
        ]);
      case "ranking":
        return JSON.stringify(["ranking", state.ranking]);
      default: {
        // 締め切り・正解発表でも組み直さず、出題の画面を残す（同点決勝の結果だけは別の画面）
        const phase = state.phase === "reveal" && state.tiebreak ? "reveal" : "question";
        // 出し直し・リセットのたびに`round`が変わる
        return `${phase}:${state.question?.round ?? state.tiebreak?.round}`;
      }
    }
  }

  const builders = { idle, question, closed: question, reveal: question, ranking };

  function reset() {
    sceneKey = "";
    timers.forEach(clearTimeout);
    intervals.forEach(clearInterval);
    frames.forEach((stop) => stop());
    timers = [];
    intervals = [];
    frames = [];
    update = () => {};
  }

  return {
    render(state) {
      const key = keyOf(state);
      if (key !== sceneKey) {
        reset();
        sceneKey = key;
        scene.className = `scene ${state.intro ? "intro" : state.phase}`;
        const build = state.intro
          ? intro
          : state.cut
          ? cut
          : state.standby
          ? standby
          : !state.tiebreak
          ? builders[state.phase]
          : state.phase === "reveal"
            ? tiebreakReveal
            : tiebreakAsking;
        scene.replaceChildren(...build(state));
        fitText(scene);
      }
      update(state);
    },
    setReconnecting(reconnecting) {
      lost.hidden = !reconnecting;
    },
    reset,
  };
}
