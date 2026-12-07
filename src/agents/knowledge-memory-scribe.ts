type ImportFile = { path: string; sha256?: string };
type ImportProgress = {
  files?: readonly ImportFile[];
  completed: readonly string[];
  nextOffset?: number;
  lanceDbStatus?: "unavailable" | "failed";
};

/** Projects this run's checkpoint results, not the model's recollection of earlier runs. */
export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    { sha256?: string; state: "unverified" | "skipped" | "processed" }
  >();
  private checked = false;
  // Undefined until the first page. Null means every contiguous page was checked.
  private nextLanceDbOffset?: number | null;
  private lanceDbStatus?: ImportProgress["lanceDbStatus"];

  observe = (progress: ImportProgress, completedFile?: ImportFile, pageOffset?: number): void => {
    if (pageOffset !== undefined) {
      this.lanceDbStatus = progress.lanceDbStatus;
      if (!progress.lanceDbStatus) {
        if (pageOffset === 0 || pageOffset === this.nextLanceDbOffset) {
          this.nextLanceDbOffset = progress.nextOffset ?? null;
        } else if (this.nextLanceDbOffset === undefined) {
          this.nextLanceDbOffset = 0;
        }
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
      if (!progress.lanceDbStatus) {
        this.checked = true;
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
    if (!this.checked) {
      return "Scribe status: needs attention — This run did not check the selected Memory files. Start the import again.";
    }
    const states = [...this.files.values()];
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const unverified = states.length - processed - skipped;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const morePages = typeof this.nextLanceDbOffset === "number";
    const lanceDbIssue =
      this.lanceDbStatus === "failed"
        ? "Could not read LanceDB memories. Check the Memory (LanceDB) plugin and its database."
        : morePages
          ? "More LanceDB memories remain to check."
          : this.lanceDbStatus === "unavailable"
            ? "LanceDB memories were skipped in this conversation."
            : undefined;
    let counts: string;
    if (!states.length) {
      counts = lanceDbIssue ? "" : "No Memory files to import.";
    } else if (skipped === states.length) {
      counts = `${lanceDbIssue ? "" : "Nothing new to import. "}Already imported: ${files(skipped)}.`;
    } else {
      counts = [
        processed ? `Processed ${files(processed)}.` : undefined,
        skipped ? `Skipped ${files(skipped)} that were already imported.` : undefined,
        unverified ? `Could not confirm the import for ${files(unverified)}.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
    }
    const summary = [counts, lanceDbIssue].filter(Boolean).join(" ");
    const needsRetry =
      morePages ||
      this.lanceDbStatus === "failed" ||
      states.some(({ state, sha256 }) => state === "unverified" && sha256);
    return needsRetry
      ? `Scribe status: needs attention — ${summary} Start the import again.`
      : `Scribe status: done — ${summary}`;
  }
}
