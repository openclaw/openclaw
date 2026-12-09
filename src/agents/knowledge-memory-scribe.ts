import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";

type ImportFile = { path: string; sha256?: string };
type ImportProgress = {
  files?: readonly ImportFile[];
  completed: readonly string[];
  nextCursor?: string;
  /** Input cursor on a LanceDB page receipt. A first page has a null cursor. */
  lanceDbPageCursor?: string | null;
  lanceDbStatus?: "unavailable" | "failed" | "migration-required" | "plugin-required";
  noDurableFacts?: string;
  unchanged?: true;
};

const lanceDbRecovery = {
  "migration-required":
    "These LanceDB memories have no assigned agent. Run openclaw doctor --fix, then restart OpenClaw.",
  "plugin-required":
    "To import saved memories, make sure the Memory (LanceDB) plugin is installed, up to date, and allowed.",
};

function reportedStatus(text: string) {
  return text
    .split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i)
    .map((line) =>
      line
        .replace(/[*\x60>]/g, "")
        .trim()
        .replace(/^_+|_+$/g, ""),
    )
    .findLast((line) => /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line));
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

export function createMemoryScribeWork(
  scribe: unknown,
  config: OpenClawConfig = {},
): MemoryScribeWork | undefined {
  if (isMemoryScribeSelection(scribe)) {
    return new MemoryScribeWork(scribe.sources, config);
  }
  return scribe === "memory" ? new MemoryScribeWork() : undefined;
}

/** Projects this run's checkpoint results, not the model's recollection of earlier runs. */
export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    { sha256?: string; state: "unverified" | "skipped" | "processed" | "reviewed" }
  >();
  private workspaceChecked = false;
  // null starts the scan, a row ID continues it, and undefined means the last page was read.
  private nextLanceDbCursor: string | null | undefined;
  private lanceDbStatus?: ImportProgress["lanceDbStatus"];

  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;
  private lastContinuation?: string;

  constructor(
    readonly sources?: readonly MemoryScribeSource[],
    config: OpenClawConfig = {},
  ) {
    if (sources?.includes("memory-md")) {
      this.nextLanceDbCursor = hasLanceDbImportSource(config) ? null : undefined;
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
    progress: ImportProgress | { hashForListedRow: string },
    completedFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
  ): Promise<string | undefined> => {
    if ("hashForListedRow" in progress) {
      return this.files.get(progress.hashForListedRow)?.sha256;
    }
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
    if (completedFile) {
      const checked = this.files.get(completedFile.path);
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        checked.sha256 === completedFile.sha256
      ) {
        checked.state = progress.unchanged
          ? "skipped"
          : progress.noDurableFacts
            ? "reviewed"
            : "processed";
      }
    } else if (progress.files) {
      if (pageCursor === undefined) {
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
        this.workspaceChecked = true;
        for (const path of paths) {
          this.missingWorkspace.delete(path);
        }
      }
      const completed = new Set(progress.completed);
      for (const { path, sha256 } of progress.files) {
        const previous = this.files.get(path);
        if (
          (previous?.state === "processed" || previous?.state === "reviewed") &&
          previous.sha256 === sha256
        ) {
          continue;
        }
        this.files.set(path, { sha256, state: completed.has(path) ? "skipped" : "unverified" });
      }
    }
    return this.nextAction();
  };

  private nextAction(): string | undefined {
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
      if (path.startsWith("lancedb:")) {
        return `Call knowledge_memory_import_progress with {"operation":"complete","file":${JSON.stringify(path)},"result":{"items":[{"kind":"<claim kind>","text":"<claim from this row>"}]}}. Use the returned row for its claims. Omit excerpt so the tool uses the original text. For a row above the excerpt limit, quote a verbatim passage per batch. If the row has no durable facts, give result.noDurableFacts explaining why.`;
      }
      const read = `Call read with ${JSON.stringify({ path })} and use that file’s contents.`;
      const fileArg = JSON.stringify({ path, sha256: file.sha256 });
      if (path === "DREAMS.md") {
        return `${read} Save grounded inferences with knowledge_create_claim, then call knowledge_memory_import_progress with operation "complete" and file ${fileArg}.`;
      }
      return `${read} Call knowledge_memory_import_progress with {"operation":"complete","file":${fileArg},"result":{"excerpt":"<exact passage>","items":[{"kind":"fact","text":"<fact from that passage>"}]}}. Replace the example with this source’s evidence and items, including facts already known. Only if it contains no durable facts, give result.noDurableFacts explaining why.`;
    }
    const missing = this.missingWorkspace.values().next().value;
    if (!this.workspaceChecked || (missing === "memory/" && !this.dailyInventory)) {
      return 'Call knowledge_memory_import_progress with {"operation":"check"} to check the workspace sources selected in the import dialog.';
    }
    if (missing && missing !== "memory/") {
      const check = { operation: "check", files: [{ path: missing }] };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
    }
    if (
      this.sources.includes("memory-md") &&
      !this.lanceDbStatus &&
      this.nextLanceDbCursor !== undefined
    ) {
      const page = { operation: "lancedb", cursor: this.nextLanceDbCursor ?? undefined };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(page)} to check this agent’s saved memories.`;
    }
    return undefined;
  }

  continueIncomplete(finalText: string): string | undefined {
    const next = this.nextAction();
    if (
      !next ||
      next === this.lastContinuation ||
      (!/^Scribe status\s*:\s*done\b/i.test(reportedStatus(finalText) ?? "") &&
        finalText.trim() !== this.report())
    ) {
      return undefined;
    }
    this.lastContinuation = next;
    return next;
  }

  formatReport = (text: string): string | undefined => {
    const status = reportedStatus(text) ?? "";
    if (/^Scribe status\s*:\s*done\b/i.test(status)) {
      return this.report();
    }
    const recovery = this.lanceDbStatus;
    if (
      (recovery === "migration-required" || recovery === "plugin-required") &&
      /^Scribe status\s*:\s*(?:failed|needs[ -]attention)\b/i.test(status) &&
      !text.includes(lanceDbRecovery[recovery])
    ) {
      return this.report(text.trim());
    }
    return undefined;
  };

  report(failure?: string): string {
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const reviewed = states.filter(({ state }) => state === "reviewed").length;
    const unverified = states.length - processed - skipped - reviewed;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const morePages = typeof this.nextLanceDbCursor === "string";
    const uncheckedLanceDb =
      this.sources?.includes("memory-md") && this.nextLanceDbCursor === null && !this.lanceDbStatus;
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
      lanceDbIssue,
    ]
      .filter(Boolean)
      .join(" ");
    let counts: string;
    if (!states.length) {
      counts = issues ? "" : "No Memory files to import.";
    } else if (skipped === states.length) {
      counts = `${issues ? "" : "Nothing new to import. "}Already imported: ${files(skipped)}.`;
    } else {
      counts = [
        processed ? `Processed ${files(processed)}.` : undefined,
        reviewed ? `Reviewed ${files(reviewed)} with no durable facts reported.` : undefined,
        skipped ? `Skipped ${files(skipped)} already imported.` : undefined,
        unverified ? `Could not confirm the import for ${files(unverified)}.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    }
    const summary = [counts, issues].filter(Boolean).join(" ");
    const needsRetry =
      !this.workspaceChecked ||
      missing.length > 0 ||
      uncheckedLanceDb ||
      morePages ||
      (this.lanceDbStatus !== undefined && this.lanceDbStatus !== "unavailable") ||
      states.some(({ state, sha256 }) => state === "unverified" && (this.sources || sha256));
    return needsRetry
      ? `${failure ?? "Scribe status: needs attention —"} ${summary} Start the import again.`
      : `Scribe status: done — ${summary}`;
  }
}
