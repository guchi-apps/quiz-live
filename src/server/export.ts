/** 結果の書き出し（CSV）。Excelで開く前提で、UTF-8のBOMとCRLFを付ける。 */
import type { EventConfig } from "../shared/config";
import type { ExportKind } from "../shared/protocol";
import type { Standings } from "./scoring";
import type { Participant } from "./views";

export interface ExportInput {
  config: EventConfig;
  standings: Standings;
  participants: Participant[];
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>;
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

const toCsv = (rows: Cell[][]) =>
  `﻿${rows.map((row) => row.map(escapeCell).join(",")).join("\r\n")}\r\n`;

function rows(kind: ExportKind, input: ExportInput): Cell[][] {
  const { config, standings, participants, answers } = input;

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

  // 回答の一覧。登録順に1人1行
  const teamNames = new Map(config.teams.map((team) => [team.code, team.name]));
  return [
    [
      "ニックネーム",
      "チーム",
      ...config.questions.map(
        (question, index) => `第${index + 1}問（正解: ${question.choices[question.answer - 1]}）`,
      ),
    ],
    ...participants.map((participant) => [
      participant.nickname,
      teamNames.get(participant.teamCode ?? "") ?? null,
      ...config.questions.map((question, index) => {
        const choice = answers.get(index + 1)?.get(participant.id);
        return choice === undefined ? null : (question.choices[choice - 1] ?? null);
      }),
    ]),
  ];
}

export const buildCsv = (kind: ExportKind, input: ExportInput): string => toCsv(rows(kind, input));
