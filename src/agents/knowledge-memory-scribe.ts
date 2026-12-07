type ImportFile = { path: string; sha256?: string };
type ImportProgress = { files?: readonly ImportFile[]; completed: readonly string[] };

/** Projects this run's checkpoint results, not the model's recollection of earlier runs. */
export class MemoryScribeWork {
  private readonly files = new Map<
    string,
    { sha256?: string; state: "unverified" | "skipped" | "processed" }
  >();
  private checked = false;

  observe = (progress: ImportProgress, completedFile?: ImportFile): void => {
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
      this.checked = true;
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
    if (!states.length) {
      return "Scribe status: done — No Memory files to import.";
    }
    const processed = states.filter(({ state }) => state === "processed").length;
    const skipped = states.filter(({ state }) => state === "skipped").length;
    const unverified = states.length - processed - skipped;
    const noun = [...this.files.keys()].some((path) => path.startsWith("lancedb:"))
      ? "source"
      : "file";
    const files = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    if (skipped === states.length) {
      return `Scribe status: done — Nothing new to import. Already imported: ${files(skipped)}.`;
    }
    const summary = [
      processed ? `Processed ${files(processed)}.` : undefined,
      skipped ? `Skipped ${files(skipped)} that were already imported.` : undefined,
      unverified ? `Could not confirm the import for ${files(unverified)}.` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    const needsRetry = states.some(({ state, sha256 }) => state === "unverified" && sha256);
    return needsRetry
      ? `Scribe status: needs attention — ${summary} Start the import again.`
      : `Scribe status: done — ${summary}`;
  }
}
