/** 結果の書き出し（CSV）。Excelで開く前提で、UTF-8のBOMとCRLFを付ける。 */
import { isSharedAnswer, type EventConfig, type Question } from "../shared/config";
import type { ExportKind } from "../shared/protocol";
import type { Standings } from "./scoring";
import type { Participant } from "./views";

export interface ExportInput {
  config: EventConfig;
  standings: Standings;
  participants: Participant[];
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>;
  /** 数値予想問題の番号 → 参加者ID → 予想値 */
  guesses: Map<number, Map<string, number>>;
}

type Cell = string | number | null;

/**
 * ニックネームは自由入力なので、`=`などで始まる値はExcelが数式として実行する。
 * 先頭に`'`を付けて文字列にする（負の数はそのまま）。
 */
function escapeCell(value: Cell): string {
  let text = value === null ? "" : String(value);
  if (/^[=+\-@\t\r＝＋－＠]/.test(text) && !/^-\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 画像だけの選択肢は、文字の代わりに記号で書く */
const choiceText = ({ choices }: Question, index: number): string | null =>
  choices[index] === "" ? `${"ABCD"[index]}（画像）` : (choices[index] ?? null);

const toCsv = (rows: Cell[][]) =>
  `﻿${rows.map((row) => row.map(escapeCell).join(",")).join("\r\n")}\r\n`;

function rows(kind: ExportKind, input: ExportInput): Cell[][] {
  const { config, standings, participants, answers, guesses } = input;

  if (kind === "ranking") {
    return [
      ["順位", "ニックネーム", "チーム", "得点", "正解数"],
      ...standings.individuals.map((entry) => [
        entry.rank,
        entry.nickname,
        entry.teamName,
        entry.score,
        entry.correct,
      ]),
    ];
  }

  if (kind === "teams") {
    return [
      ["順位", "チーム", "得点", "人数"],
      ...standings.teams.map((team) => [team.rank, team.name, team.score, team.members]),
    ];
  }

  const header = config.questions.map(
    (question, index) => `第${index + 1}問（正解: ${choiceText(question, question.answer - 1)}）`,
  );

  const tiebreakHeader = config.tiebreakQuestions.map(
    ({ answer, unit }, index) => `数値予想問題${index + 1}（正解: ${answer}${unit ? ` ${unit}` : ""}）`,
  );

  // 1チーム1回答は1チーム1行。回答・予想値に押した人を添える
  if (isSharedAnswer(config)) {
    const byId = new Map(participants.map((participant) => [participant.id, participant]));
    /** チームの回答（チームの誰かの行として1件だけ残る）と押した人 */
    const teamValue = (byParticipant: Map<string, number> | undefined, code: string) => {
      for (const [id, value] of byParticipant ?? []) {
        const by = byId.get(id);
        if (by?.teamCode === code) return { value, by: by.nickname };
      }
      return null;
    };
    return [
      ["チーム", ...header, ...tiebreakHeader],
      ...config.teams.map((team) => [
        team.name,
        ...config.questions.map((question, index) => {
          const found = teamValue(answers.get(index + 1), team.code);
          return found && `${choiceText(question, found.value - 1)}（${found.by}）`;
        }),
        ...config.tiebreakQuestions.map((_, index) => {
          const found = teamValue(guesses.get(index + 1), team.code);
          return found && `${found.value}（${found.by}）`;
        }),
      ]),
    ];
  }

  // 回答の一覧。登録順に1人1行。通常の問題の右に、同点決勝の予想値を並べる
  // （チーム戦の予想はチームで1つなので、送った人の行にだけ入る）
  const teamNames = new Map(config.teams.map((team) => [team.code, team.name]));
  return [
    [
      "ニックネーム",
      "チーム",
      ...header,
      ...tiebreakHeader,
    ],
    ...participants.map((participant) => [
      participant.nickname,
      teamNames.get(participant.teamCode ?? "") ?? null,
      ...config.questions.map((question, index) => {
        const choice = answers.get(index + 1)?.get(participant.id);
        return choice === undefined ? null : choiceText(question, choice - 1);
      }),
      ...config.tiebreakQuestions.map(
        (_, index) => guesses.get(index + 1)?.get(participant.id) ?? null,
      ),
    ]),
  ];
}

export const buildCsv = (kind: ExportKind, input: ExportInput): string => toCsv(rows(kind, input));
