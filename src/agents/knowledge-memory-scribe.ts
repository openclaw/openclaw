import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";

type ImportFile = { path: string; sha256?: string; text?: string };
type PresentRow = (path: string, passage: number, text: string, nextAction: string) => number;
type PresentedRow = { sha256: string; range?: [number, number] };
type ImportProgress = {
  files?: readonly ImportFile[];
  finishedPassage?: number;
  completed: readonly string[];
  saved?: number;
  nextCursor?: string;
  lanceDbPageCursor?: string | null;
  lanceDbLookup?: boolean;
  expectsLanceDb?: boolean;
  lanceDbStatus?: "unavailable" | "failed" | "migration-required" | "plugin-required";
  noDurableFacts?: string;
  unchanged?: true;
};

const unassignedLanceDb = "These LanceDB memories have no assigned agent.";
const lanceDbRecovery = {
  "migration-required": `${unassignedLanceDb} Run openclaw doctor --fix, then restart OpenClaw.`,
  "plugin-required":
    "To import saved memories, make sure the Memory (LanceDB) plugin is installed, up to date, and allowed.",
};

function reportedStatus(text: string) {
  const lines = text.split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i).map((line) =>
    line
      .replace(/[*\x60>]/g, "")
      .trim()
      .replace(/^_+|_+$/g, ""),
  );
  const index = lines.findLastIndex((line) =>
    /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line),
  );
  return index < 0 ? undefined : lines.slice(index).filter(Boolean).join(" ");
}

export function hasLanceDbImportSource(
  config: OpenClawConfig,
  stateDir = resolveStateDir(),
): boolean {
  return (
    Boolean(config.plugins?.entries?.["memory-lancedb"]?.config?.dbPath) ||
    existsSync(join(stateDir, "memory", "lancedb", "memories.lance"))
  );
}

export function createMemoryScribeWork(scribe: unknown): MemoryScribeWork | undefined {
  if (isMemoryScribeSelection(scribe)) {
    return new MemoryScribeWork(scribe.sources);
  }
  return scribe === "memory" ? new MemoryScribeWork() : undefined;
}

/** Projects this run's checkpoint results, not the model's recollection of earlier runs. */
export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    {
      sha256?: string;
      state: "unverified" | "skipped" | "processed" | "reviewed";
      row?: { text: string; start: number; end?: number; passage: number };
      facts?: "saved" | "known";
    }
  >();
  private workspaceChecked = false;
  private nextLanceDbCursor: string | null | undefined;
  private lanceDbStatus?: ImportProgress["lanceDbStatus"];

  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;
  private lastContinuation?: string;
  private inputRejected = false;

  constructor(readonly sources?: readonly MemoryScribeSource[]) {
    if (sources?.includes("memory-md")) {
      this.nextLanceDbCursor = null;
      this.missingWorkspace.add("MEMORY.md");
    }
    if (sources?.includes("dreams")) {
      this.missingWorkspace.add("DREAMS.md");
    }
    if (sources?.includes("daily-notes")) {
      this.missingWorkspace.add("memory/");
    }
  }

  observe = async (
    progress: ImportProgress | { listedSource: string; passage?: number } | { inputRejected: true },
    sourceFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
    presentRow?: PresentRow,
  ): Promise<string | PresentedRow | undefined> => {
    if ("inputRejected" in progress) {
      this.inputRejected = true;
      return undefined;
    }
    if ("listedSource" in progress) {
      const file = this.files.get(progress.listedSource);
      if (!file?.sha256) {
        return undefined;
      }
      if (!progress.listedSource.startsWith("lancedb:") || file.state !== "unverified") {
        return { sha256: file.sha256 };
      }
      const row = file.row;
      return row?.end !== undefined && row.passage === (progress.passage ?? 1)
        ? { sha256: file.sha256, range: [row.start, row.end] }
        : undefined;
    }
    this.inputRejected = false;
    const pageCursor = progress.lanceDbPageCursor;
    if (
      pageCursor === null ||
      (pageCursor !== undefined && pageCursor === this.nextLanceDbCursor)
    ) {
      this.lanceDbStatus = progress.lanceDbStatus;
      if (!progress.lanceDbStatus) {
        this.nextLanceDbCursor = progress.nextCursor;
      }
    }
    if (sourceFile) {
      const checked = this.files.get(sourceFile.path);
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        checked.sha256 === sourceFile.sha256
      ) {
        if (progress.saved !== undefined && checked.facts !== "saved") {
          checked.facts = progress.saved > 0 ? "saved" : "known";
        }
        if (progress.completed.includes(sourceFile.path)) {
          checked.state = progress.unchanged
            ? "skipped"
            : progress.noDurableFacts && !checked.facts
              ? "reviewed"
              : "processed";
          delete checked.row;
        } else if (
          checked.row?.end !== undefined &&
          checked.row.passage === progress.finishedPassage
        ) {
          checked.row.start = checked.row.end;
          delete checked.row.end;
          checked.row.passage++;
        }
      }
    } else if (progress.files) {
      if (pageCursor === undefined && !progress.lanceDbLookup) {
        const paths = requestedPaths ?? progress.files.map((file) => file.path);
        if (this.missingWorkspace.has("memory/") && listDaily) {
          this.dailyInventory ??= listDaily()
            .then((names) => {
              if (names !== undefined) {
                this.missingWorkspace.delete("memory/");
                for (const name of names) {
                  this.missingWorkspace.add(name);
                }
              }
            })
            .catch((error: unknown) => {
              this.dailyInventory = undefined;
              throw error;
            });
          await this.dailyInventory;
        }
        if (
          !this.workspaceChecked &&
          this.nextLanceDbCursor === null &&
          !this.lanceDbStatus &&
          progress.expectsLanceDb === false
        ) {
          this.nextLanceDbCursor = undefined;
        }
        this.workspaceChecked = true;
        for (const path of paths) {
          this.missingWorkspace.delete(path);
        }
      }
      const completed = new Set(progress.completed);
      for (const { path, sha256, text } of progress.files) {
        const previous = this.files.get(path);
        if (
          previous &&
          previous.sha256 === sha256 &&
          (previous.state === "processed" ||
            previous.state === "reviewed" ||
            (previous.state === "unverified" && !completed.has(path)))
        ) {
          continue;
        }
        this.files.set(path, {
          sha256,
          state: completed.has(path) ? "skipped" : "unverified",
          ...(text && !completed.has(path) ? { row: { text, start: 0, passage: 1 } } : {}),
        });
      }
    }
    const next = this.nextAction(presentRow);
    if (
      !next &&
      (this.lanceDbStatus === "migration-required" || this.lanceDbStatus === "plugin-required")
    ) {
      return `End the run with this final reply. ${this.report()}`;
    }
    return next;
  };

  private nextAction(presentRow?: PresentRow): string | undefined {
    if (!this.sources) {
      return undefined;
    }
    for (const [path, file] of this.files) {
      if (file.state !== "unverified") {
        continue;
      }
      if (!file.sha256) {
        return `Check ${JSON.stringify(path)} with its SHA-256 from the authorized workspace. If the hash is unavailable, save its facts without a checkpoint and report that the file could not be confirmed.`;
      }
      if (file.row) {
        const row = file.row;
        const passage = `#${row.passage}`;
        const action = `Use the accompanying source text. Call knowledge_memory_import_progress with ${JSON.stringify({ operation: "complete", file: { path }, result: { excerpt: passage, items: [{ kind: "fact", text: "<claim from this passage>" }] } })}. Include supported facts, preferences and decisions. For a detail to omit, use kind "skip" and its specific reason as text.`;
        if (presentRow) {
          const length = presentRow(path, row.passage, row.text.slice(row.start, row.end), action);
          row.end = row.start + length;
        }
        return action;
      }
      const read = `Call read with ${JSON.stringify({ path })} and use that file’s contents.`;
      if (path === "DREAMS.md") {
        return `${read} Save grounded inferences with knowledge_create_claim, then call knowledge_memory_import_progress with ${JSON.stringify({ operation: "complete", file: { path, sha256: file.sha256 }, result: { excerpt: "", items: [{ kind: "skip", text: "<explain the diary review>" }] } })}.`;
      }
      return `${read} Use save for earlier batches and quotations. For the file’s final batch, call knowledge_memory_import_progress with ${JSON.stringify({ operation: "complete", file: { path, sha256: file.sha256 }, result: { excerpt: "<exact passage>", items: [{ kind: "fact", text: "<fact from that passage>" }] } })}. Replace the example with this source’s evidence and items, including facts already known. Standing preferences and decisions are durable. Only use kind "skip" for an omitted detail, with its reason as text.`;
    }
    const missing = this.missingWorkspace.values().next().value;
    if (!this.workspaceChecked || (missing === "memory/" && !this.dailyInventory)) {
      return 'Call knowledge_memory_import_progress with {"operation":"check","file":{"path":"workspace"}} to check the workspace sources selected in the import dialog.';
    }
    if (missing && missing !== "memory/") {
      const check = { operation: "check", file: { path: missing } };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
    }
    if (
      this.sources.includes("memory-md") &&
      !this.lanceDbStatus &&
      this.nextLanceDbCursor !== undefined
    ) {
      const page = {
        operation: "check",
        file: { path: "lancedb" },
        cursor: this.nextLanceDbCursor ?? undefined,
      };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(page)} to check this agent’s saved memories.`;
    }
    return undefined;
  }

  continueIncomplete(finalText: string): string | undefined {
    const correction = this.inputRejected
      ? 'The previous call saved nothing. Call knowledge_memory_import_progress with {"operation":"check","file":{"path":"workspace"}} and follow its nextAction.'
      : undefined;
    const next = this.nextAction() ?? correction;
    if (
      !next ||
      next === this.lastContinuation ||
      (!correction &&
        !/^Scribe status\s*:\s*done\b/i.test(reportedStatus(finalText) ?? "") &&
        finalText.trim() !== this.report())
    ) {
      return undefined;
    }
    this.lastContinuation = next;
    this.inputRejected = false;
    return correction ?? next;
  }

  formatReport = (text: string): string | undefined => {
    const status = reportedStatus(text) ?? "";
    if (/^Scribe status\s*:\s*done\b/i.test(status)) {
      return this.report();
    }
    const failure =
      /^(Scribe status\s*:\s*(?:failed|needs[ -]attention))\b\s*[—–:-]?\s*(.*)$/i.exec(status);
    if (failure) {
      const recovery = this.lanceDbStatus;
      if (recovery === "migration-required" || recovery === "plugin-required") {
        const normalize = (clause: string) =>
          clause
            .replace(/[.!?;]+$/, "")
            .trim()
            .toLowerCase();
        const known = new Set(
          [...lanceDbRecovery[recovery].split(/(?<=[.!?])\s+/), "Start the import again."].map(
            normalize,
          ),
        );
        const detail = failure[2]!
          .split(/(?<=[.!?;])\s+/)
          .filter((sentence) => {
            const clause = normalize(sentence);
            if (!clause || known.has(clause)) {
              return false;
            }
            if (recovery !== "migration-required") {
              return true;
            }
            const isProgress =
              /^(?:(?:\d+ )?(?:lancedb )?memor(?:y|ies) (?:were |was )?processed|processed \d+ (?:lancedb )?memor(?:y|ies))(?: but not assigned to an agent)?$/.test(
                clause,
              );
            return (
              !isProgress &&
              ![
                "lancedb migration required",
                "lancedb migration is required",
                "lancedb needs migration",
              ].includes(clause)
            );
          })
          .join(" ");
        return this.report(detail ? `${failure[1]} — ${detail}` : undefined);
      }
      if (
        recovery ||
        [...this.files.values()].some((file) => file.facts || file.state === "processed")
      ) {
        return this.report(status);
      }
    }
    return undefined;
  };

  report(failure?: string): string {
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const reviewed = states.filter(({ state }) => state === "reviewed").length;
    const partial = states.filter(
      (file) => file.state === "unverified" && file.facts === "saved",
    ).length;
    const unverified = states.length - processed - skipped - reviewed - partial;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const morePages = typeof this.nextLanceDbCursor === "string";
    const uncheckedLanceDb =
      this.workspaceChecked &&
      this.nextLanceDbCursor === null &&
      (!this.lanceDbStatus || this.lanceDbStatus === "unavailable");
    const missing = [
      this.missingWorkspace.has("MEMORY.md") ? "MEMORY.md" : undefined,
      this.missingWorkspace.has("DREAMS.md") ? "DREAMS.md" : undefined,
      [...this.missingWorkspace].some((path) => path.startsWith("memory/"))
        ? "daily notes"
        : undefined,
    ].filter(Boolean);
    const lanceDbIssue = this.lanceDbStatus
      ? {
          ...lanceDbRecovery,
          "migration-required": /\bopenclaw doctor --fix\b/i.test(failure ?? "")
            ? [
                unassignedLanceDb,
                /\brestart OpenClaw\b/i.test(failure ?? "") ? undefined : "Restart OpenClaw.",
              ]
                .filter(Boolean)
                .join(" ")
            : lanceDbRecovery["migration-required"],
          failed:
            "Could not read LanceDB memories. Check the Memory (LanceDB) plugin and its database.",
          unavailable: "LanceDB memories were skipped in this conversation.",
        }[this.lanceDbStatus]
      : morePages
        ? "More LanceDB memories remain to check."
        : undefined;
    const issues = [
      !this.workspaceChecked
        ? "This run did not check the selected Memory files."
        : missing.length
          ? `This run did not finish checking ${missing.join(", ")}.`
          : undefined,
      uncheckedLanceDb ? "This run did not check the selected LanceDB memories." : undefined,
      lanceDbIssue && !failure?.includes(lanceDbIssue) ? lanceDbIssue : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    let counts: string;
    if (!states.length) {
      counts = issues || failure ? "" : "No Memory files to import.";
    } else if (skipped === states.length) {
      counts = `${issues || failure ? "" : "Nothing new to import. "}Already imported: ${files(skipped)}.`;
    } else {
      counts = [
        processed ? `Processed ${files(processed)}.` : undefined,
        reviewed ? `Reviewed ${files(reviewed)} with no durable facts reported.` : undefined,
        skipped ? `Skipped ${files(skipped)} already imported.` : undefined,
        partial ? `Saved facts from ${files(partial)} without a completed checkpoint.` : undefined,
        unverified ? `Could not confirm the import for ${files(unverified)}.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    }
    const summary = [counts, issues].filter((part) => part && !failure?.includes(part)).join(" ");
    const needsRetry =
      !this.workspaceChecked ||
      missing.length > 0 ||
      uncheckedLanceDb ||
      morePages ||
      (this.lanceDbStatus !== undefined && this.lanceDbStatus !== "unavailable") ||
      states.some(({ state, sha256 }) => state === "unverified" && (this.sources || sha256));
    if (!needsRetry && !failure) {
      return `Scribe status: done — ${summary}`;
    }
    return [
      failure ?? "Scribe status: needs attention —",
      summary,
      /\b(?:and retry|then retry|start the import again)\b/i.test(failure ?? "")
        ? undefined
        : "Start the import again.",
    ]
      .filter(Boolean)
      .join(" ");
  }
}
