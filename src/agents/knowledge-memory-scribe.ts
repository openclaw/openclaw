import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";

type ImportFile = { path: string; sha256?: string };
type ImportProgress = {
  files?: readonly ImportFile[];
  completed: readonly string[];
  nextCursor?: string;
  lanceDbStatus?: "unavailable" | "failed";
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
    { sha256?: string; state: "unverified" | "skipped" | "processed" }
  >();
  private workspaceChecked = false;
  private lanceDbChecked = false;
  private nextLanceDbCursor?: string;
  private lanceDbStatus?: ImportProgress["lanceDbStatus"];

  private readonly missingWorkspace = new Set<string>();
  private dailyInventory?: Promise<void>;

  constructor(private readonly sources?: readonly MemoryScribeSource[]) {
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
    completedFile?: ImportFile,
    pageCursor?: string | null,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
  ): Promise<void> => {
    // A null cursor starts the scan. Later pages only advance the continuation they answered.
    if (
      pageCursor === null ||
      (pageCursor !== undefined && pageCursor === this.nextLanceDbCursor)
    ) {
      this.lanceDbChecked = true;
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
        checked.state = "processed";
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
        this.workspaceChecked ||=
          requestedPaths === undefined ||
          paths.length > 0 ||
          this.sources?.includes("daily-notes") === true;
        for (const path of paths) {
          this.missingWorkspace.delete(path);
        }
        // Only an isolated workspace still needs the caller's own directory listing.
        if (!paths.length || paths.some((path) => path.startsWith("memory/"))) {
          this.missingWorkspace.delete("memory/");
        }
      }
      const completed = new Set(progress.completed);
      for (const { path, sha256 } of progress.files) {
        const previous = this.files.get(path);
        if (previous?.state === "processed" && previous.sha256 === sha256) {
          continue;
        }
        this.files.set(path, { sha256, state: completed.has(path) ? "skipped" : "unverified" });
      }
    }
  };

  formatReport = (text: string): string | undefined => {
    const status = text
      .split("\n")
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
    const unverified = states.length - processed - skipped;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const morePages = this.nextLanceDbCursor !== undefined;
    const uncheckedLanceDb = this.sources?.includes("memory-md") && !this.lanceDbChecked;
    const missing = [
      this.missingWorkspace.has("MEMORY.md") ? "MEMORY.md" : undefined,
      this.missingWorkspace.has("DREAMS.md") ? "DREAMS.md" : undefined,
      [...this.missingWorkspace].some((path) => path.startsWith("memory/"))
        ? "daily notes"
        : undefined,
    ].filter(Boolean);
    const lanceDbIssue =
      this.lanceDbStatus === "failed"
        ? "Could not read LanceDB memories. Check the Memory (LanceDB) plugin and its database."
        : morePages
          ? "More LanceDB memories remain to check."
          : this.lanceDbStatus === "unavailable"
            ? "LanceDB memories were skipped in this conversation."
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
        skipped ? `Skipped ${files(skipped)} that were already imported.` : undefined,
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
      this.lanceDbStatus === "failed" ||
      states.some(({ state, sha256 }) => state === "unverified" && sha256);
    return needsRetry
      ? `Scribe status: needs attention — ${summary} Start the import again.`
      : `Scribe status: done — ${summary}`;
  }
}
