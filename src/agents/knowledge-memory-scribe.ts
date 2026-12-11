import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";

type ImportFile = { path: string; sha256?: string };
type ImportProgress = {
  files?: readonly ImportFile[];
  completed: readonly string[];
  saved?: number;
  alreadyKnown?: number;
  noDurableFacts?: string;
  noGroundedObservations?: string;
  unchanged?: true;
};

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
      retained?: boolean;
      state: "unverified" | "skipped" | "processed" | "reviewed";
    }
  >();
  private workspaceChecked = false;
  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;
  private lastContinuation?: string;

  constructor(readonly sources?: readonly MemoryScribeSource[]) {
    if (sources?.includes("memory-md")) {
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
    progress: ImportProgress,
    writtenFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
  ): Promise<string | undefined> => {
    if (writtenFile) {
      const checked = this.files.get(writtenFile.path);
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        (checked.sha256 === writtenFile.sha256 ||
          (!writtenFile.sha256 && !progress.completed.length))
      ) {
        if (progress.saved || progress.alreadyKnown) {
          checked.retained = true;
        }
        if (progress.completed.includes(writtenFile.path)) {
          checked.state = progress.unchanged
            ? "skipped"
            : !checked.retained && (progress.noDurableFacts || progress.noGroundedObservations)
              ? "reviewed"
              : "processed";
        }
      }
    } else if (progress.files) {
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
      const completed = new Set(progress.completed);
      for (const { path, sha256 } of progress.files) {
        const previous = this.files.get(path);
        if (
          previous &&
          previous.sha256 === sha256 &&
          (previous.state === "processed" ||
            previous.state === "reviewed" ||
            (previous.retained && !completed.has(path)))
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
        const save = path === "DREAMS.md" ? "record_observation" : "save";
        return `Check ${JSON.stringify(path)} with its SHA-256 from the authorized workspace. If the hash is unavailable, use operation "${save}" without a checkpoint and report that the file could not be confirmed.`;
      }
      const read = `Call read with ${JSON.stringify({ path })} and follow each continuation until the end of the file.`;
      if (path === "DREAMS.md") {
        const record = JSON.stringify({
          operation: "record_observation",
          sha256: file.sha256,
          about: "",
          observation: "",
        });
        const empty = JSON.stringify({
          operation: "no_grounded_observations",
          sha256: file.sha256,
          reason: "",
        });
        return `${read} Finish this diary before reading the next file. Consider each statement. What does it say was present, absent or uncertain about a specific subject? To retain a finding, call knowledge_memory_import_progress with ${record}. Fill about with the short subject phrase and observation with the exact words about it, preserving uncertainty. Include excerpt when you need more context to identify the entry. Include the checked hash on the last observation to complete the diary. Omit it on earlier observations. Use an empty review only when none of the entries says anything about a subject beyond the diary itself. In that case, use ${empty} and explain why.`;
      }
      const complete = (result: Record<string, unknown>) =>
        JSON.stringify({ operation: "complete", file: { path, sha256: file.sha256 }, result });
      const noteDate = /^memory\/(\d{4}-\d{2}-\d{2})\b/.exec(path)?.[1];
      const result = {
        excerpt: "<exact passage>",
        items: [
          {
            kind: "fact",
            text: "<fact from that passage>",
            ...(noteDate ? { occurred_at: noteDate } : {}),
          },
        ],
      };
      const dating = noteDate
        ? " Use the note’s date for each item unless the text gives another date."
        : "";
      return `${read} Give the durable items in the passage, including those already known. If the file has none, explain why in result.noDurableFacts.${dating} Use knowledge_memory_import_progress with ${complete(result)} for the final result. Use operation "save" for earlier passages.`;
    }
    const missing = this.missingWorkspace.values().next().value;
    if (!this.workspaceChecked || (missing === "memory/" && !this.dailyInventory)) {
      return 'Call knowledge_memory_import_progress with {"operation":"check"} to check the workspace sources selected in the import dialog.';
    }
    if (missing && missing !== "memory/") {
      const check = { operation: "check", files: [{ path: missing }] };
      return `Call knowledge_memory_import_progress with ${JSON.stringify(check)} to check this selected source.`;
    }
    return undefined;
  }

  continueIncomplete(finalText: string): string | undefined {
    const next = this.nextAction();
    if (
      !next ||
      next === this.lastContinuation ||
      (this.formatReport(finalText) === undefined && finalText.trim() !== this.report())
    ) {
      return undefined;
    }
    this.lastContinuation = next;
    return next;
  }

  formatReport = (text: string): string | undefined => {
    const status = text
      .split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i)
      .map((line) =>
        line
          .replace(/[*\x60>]/g, "")
          .trim()
          .replace(/^_+|_+$/g, ""),
      )
      .findLast((line) =>
        /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line),
      );
    return /^Scribe status\s*:\s*done\b/i.test(status ?? "") ? this.report() : undefined;
  };

  report(): string {
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const reviewed = states.filter(({ state }) => state === "reviewed").length;
    const unverified = states.length - processed - skipped - reviewed;
    const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
    const missing = [
      this.missingWorkspace.has("MEMORY.md") ? "MEMORY.md" : undefined,
      this.missingWorkspace.has("DREAMS.md") ? "DREAMS.md" : undefined,
      [...this.missingWorkspace].some((path) => path.startsWith("memory/"))
        ? "daily notes"
        : undefined,
    ].filter(Boolean);
    const issues = !this.workspaceChecked
      ? "This run did not check the selected Memory files."
      : missing.length
        ? `This run did not finish checking ${missing.join(", ")}.`
        : "";
    let counts: string;
    if (!states.length) {
      counts = issues ? "" : "No Memory files to import.";
    } else if (skipped === states.length) {
      counts = `${issues ? "" : "Nothing new to import. "}Already imported: ${files(skipped)}.`;
    } else {
      counts = [
        processed ? `Processed ${files(processed)}.` : undefined,
        reviewed ? `Reviewed ${files(reviewed)} with no items to import.` : undefined,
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
      states.some(({ state, sha256 }) => state === "unverified" && (this.sources || sha256));
    return needsRetry
      ? `Scribe status: needs attention — ${summary} Start the import again.`
      : `Scribe status: done — ${summary}`;
  }
}
