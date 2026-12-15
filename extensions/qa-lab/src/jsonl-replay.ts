import fs from "node:fs/promises";
import path from "node:path";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractQaContentText } from "./runtime-transcript.js";

export const JSONL_REPLAY_NOT_RUN =
  "No runtime replay was run. The report only lists transcripts and user turns.";

type JsonlReplayInventory = {
  status: "not-executed";
  transcripts: Array<{
    transcriptPath: string;
    userTurnCount: number;
  }>;
};

function extractTextContent(content: unknown): string {
  return extractQaContentText(content, (block) => {
    const type = normalizeOptionalString(block.type)?.toLowerCase();
    return !type || ["text", "input_text", "message", "output_text", "user_text"].includes(type)
      ? (normalizeOptionalString(block.text) ?? normalizeOptionalString(block.content))
      : undefined;
  });
}

function countJsonlReplayUserTurns(transcriptBytes: string): number {
  let turns = 0;
  for (const rawLine of transcriptBytes.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const message = isRecord(parsed.message) ? parsed.message : parsed;
    if (normalizeOptionalString(message.role)?.toLowerCase() !== "user") {
      continue;
    }
    const userText = extractTextContent(message.content);
    if (!userText) {
      continue;
    }
    turns++;
  }
  return turns;
}

async function listJsonlFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonlFiles(entryPath)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(entryPath);
    }
  }
  return files;
}

export async function inspectJsonlReplayFixtures(directory: string): Promise<JsonlReplayInventory> {
  const transcriptPaths = await listJsonlFiles(path.resolve(directory));
  const transcripts: JsonlReplayInventory["transcripts"] = [];
  for (const transcriptPath of transcriptPaths) {
    const transcriptBytes = await fs.readFile(transcriptPath, "utf8");
    transcripts.push({ transcriptPath, userTurnCount: countJsonlReplayUserTurns(transcriptBytes) });
  }
  return { status: "not-executed", transcripts };
}

export function renderJsonlReplayMarkdownReport(report: {
  generatedAt: string;
  transcripts: JsonlReplayInventory["transcripts"];
}): string {
  const totalTurns = report.transcripts.reduce((sum, entry) => sum + entry.userTurnCount, 0);
  const lines = [
    "# OpenClaw JSONL Replay Report",
    "",
    JSONL_REPLAY_NOT_RUN,
    "",
    `- Generated at: ${report.generatedAt}`,
    `- Transcripts: ${report.transcripts.length}`,
    `- User turns: ${totalTurns}`,
    "",
    "| Transcript | User turns |",
    "| --- | ---: |",
  ];

  for (const transcript of report.transcripts) {
    lines.push(`| ${path.basename(transcript.transcriptPath)} | ${transcript.userTurnCount} |`);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
