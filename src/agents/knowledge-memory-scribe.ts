import { isMemoryScribeSelection, type MemoryScribeSource } from "./knowledge-scribe-scope.js";

type ImportFile = { path: string; sha256?: string };
type ImportProgress = {
  files?: readonly ImportFile[];
  completed: readonly string[];
  nextAction?: string;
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
    { sha256?: string; state: "unverified" | "skipped" | "processed" | "reviewed"; finish?: string }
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
    completedFile?: ImportFile,
    requestedPaths?: readonly string[],
    listDaily?: () => Promise<string[] | undefined>,
    savedDiaryObservation?: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined> => {
    if (completedFile) {
      const checked = this.files.get(completedFile.path);
      if (
        checked?.state === "unverified" &&
        checked.sha256 &&
        checked.sha256 === completedFile.sha256
      ) {
        checked.state = progress.unchanged
          ? "skipped"
          : progress.noDurableFacts || progress.noGroundedObservations
            ? "reviewed"
            : "processed";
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
            (previous.finish && !completed.has(path)))
        ) {
          continue;
        }
        this.files.set(path, { sha256, state: completed.has(path) ? "skipped" : "unverified" });
      }
    }
    if (progress.nextAction) {
      const diary = this.files.get("DREAMS.md");
      if (diary) {
        delete diary.finish;
      }
      return progress.nextAction;
    }
    if (savedDiaryObservation) {
      const diary = this.files.get("DREAMS.md");
      if (diary?.state === "unverified" && diary.sha256) {
        diary.finish = JSON.stringify({ ...savedDiaryObservation, sha256: diary.sha256 });
      }
    }
    return this.nextAction();
  };

  private nextAction(): string | undefined {
    if (!this.sources) {
      return undefined;
    }
    const diary = this.files.get("DREAMS.md");
    if (diary?.state === "unverified" && diary.finish) {
      return `This observation is saved. Finish DREAMS.md before reading another file. If another grounded observation remains, record it. If this was the last one, complete the diary by calling knowledge_memory_import_progress with these arguments.\n${diary.finish}`;
    }
    for (const [path, file] of this.files) {
      if (file.state !== "unverified") {
        continue;
      }
      if (!file.sha256) {
        const next =
          path === "DREAMS.md"
            ? 'If the writer can read the source but no hash is available, use operation "record_observation" without a checkpoint. Report any source that could not be verified.'
            : "If the hash is unavailable, save its facts without a checkpoint and report that the file could not be confirmed.";
        return `Check ${JSON.stringify(path)} with its SHA-256 from the authorized workspace. ${next}`;
      }
      const read = `Call read with ${JSON.stringify({ path })} and follow each continuation until the end of the file.`;
      if (path === "DREAMS.md") {
        const empty = JSON.stringify({
          operation: "no_grounded_observations",
          sha256: file.sha256,
          reason: "<why no grounded observation was found>",
        });
        return `${read} Skip reflections, wishes, imagined possibilities and diary-status notes. Judge the passage by what it reports, including inside an entry labeled Reflection. Keep an observation about a specific subject based on a past event or recorded experience. A tentative comparison based on those observations qualifies as an agent inference. In a mixed entry, quote only that grounded detail. If none qualifies, finish with knowledge_memory_import_progress ${empty}, giving the reason. For each grounded observation call knowledge_memory_import_progress with {"operation":"record_observation","about":"<exact subject>","observation":"<exact observation>"}. Copy both from the entry text, preserving negation and uncertainty. Include a verbatim excerpt when needed to locate them. Add "sha256":"${file.sha256}" on the final observation. A single observation completes the file in one call with that hash. If a quote fails verification, retry a shorter exact clause that preserves its meaning. Leave unverified observations and ambiguous citations pending and report why.`;
      }
      const fileArg = JSON.stringify({ path, sha256: file.sha256 });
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
