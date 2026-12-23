import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { prepareAgentRunTerminalReply } from "./agent-run-terminal-reply.js";
import { scribeStatusLine } from "./knowledge-scribe-scope.js";

export class ConversationScribeWork {
  private readonly created = new Map<string, number>();
  private readonly listed = new Map<string, number | undefined>();
  private readonly covered = new Map<string, number>();
  private readonly pending = new Map<string, number | undefined>();
  private readonly missing = new Set<string>();
  private readonly readThrough = new Map<string, number>();
  private readonly published = new Map<string, number>();
  private learned = 0;
  private readonly completeHistory = new Set<string>();
  private readonly incompleteHistory = new Set<string>();
  private readonly exhausted = new Set<string>();
  private readonly emptyHistory = new Set<string>();
  private readonly historyMessages = new Set<string>();
  private readonly previousCursors = new Map<
    string,
    { through: number; recoverBoundary: boolean }
  >();
  private readonly nextHistoryOffset = new Map<string, number>();
  private planned = false;
  private remaining?: number;
  private snapshot?: {
    sources: { sessionKey: string; updatedAt: number; createdAt?: number }[];
    unavailable: number;
    start: number;
  };
  private more = true;
  private listOffset = 0;
  explicitPages = false;
  private visibility?: "self" | "tree";
  private unavailable = 0;
  private lastHint?: string;
  private stalls = 0;
  failure?: string;

  private constructor(
    private readonly sessionKey: string,
    readonly batch: number,
    private readonly activeOnly: boolean,
    private readonly eligible: (row: Record<string, unknown>) => boolean,
  ) {}

  static fromPrompt(
    sessionKey: string,
    prompt: string,
    timezone?: string,
    now = Date.now(),
  ): ConversationScribeWork | undefined {
    if (!prompt.includes("knowledge_plan_conversations")) {
      return undefined;
    }
    const settings =
      /^- Conversations: (active only|active and archived), (from any time|from the last (30|90) days|from today on \(new conversations only\))\.$/m.exec(
        prompt,
      );
    if (!settings) {
      return undefined;
    }
    const activeOnly = settings[1] === "active only";
    const earliest = settings[3] ? now - Number(settings[3]) * 86_400_000 : undefined;
    const day = settings[2]?.startsWith("from today")
      ? new Intl.DateTimeFormat("en-CA", {
          timeZone: timezone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        })
      : undefined;
    const today = day?.format(now);
    return new ConversationScribeWork(
      sessionKey,
      Number(/^- Each run: learn up to (\d+) pending conversations\.$/m.exec(prompt)?.[1] ?? 0),
      activeOnly,
      (row) => {
        if (activeOnly && row.archived === true) {
          return false;
        }
        if (earliest === undefined && !day) {
          return true;
        }
        if (typeof row.updatedAt !== "number" || !Number.isFinite(row.updatedAt)) {
          return false;
        }
        return earliest !== undefined
          ? row.updatedAt >= earliest
          : day?.format(row.updatedAt) === today;
      },
    );
  }

  observe(name: string, result: unknown, error: boolean) {
    const data = asOptionalRecord(asOptionalRecord(result)?.details);
    if (!data) {
      return;
    }
    if (name === "sessions_list" && !error && Array.isArray(data.sessions)) {
      if (this.batch && data.batchInventory === true) {
        return;
      }
      const mode = asOptionalRecord(data.visibility)?.mode;
      if (mode === "self" || mode === "tree") {
        this.visibility = mode;
      }
      if (this.batch && typeof data.listOffset === "number") {
        if (data.listOffset !== this.listOffset) {
          throw new Error(`Continue the conversation inventory from offset ${this.listOffset}.`);
        }
        if (!data.fullInventory || data.archived !== (this.activeOnly ? false : "all")) {
          throw new Error(
            `Use the same sessions_list filters for every page: this agent, archived: ${this.activeOnly ? "false" : '"all"'}, excludeSubagents: true and no other filters.`,
          );
        }
      }
      this.listOffset = typeof data.nextOffset === "number" ? data.nextOffset : 0;
      this.explicitPages = false;
      this.more = data.hasMore === true;
      const ownJob = parseCronRunScopeSuffix(this.sessionKey).baseSessionKey;
      for (const value of data.sessions) {
        const row = asOptionalRecord(value);
        if (
          typeof row?.key === "string" &&
          row.key !== this.sessionKey &&
          parseCronRunScopeSuffix(row.key).baseSessionKey !== ownJob &&
          this.eligible(row) &&
          ![row.displayName, row.label].some(
            (s) => typeof s === "string" && s.startsWith("Scribe · "),
          )
        ) {
          const activity = typeof row.updatedAt === "number" ? row.updatedAt : undefined;
          if (this.batch && (!this.listed.has(row.key) || this.listed.get(row.key) !== activity)) {
            this.snapshot = undefined;
            this.remaining = undefined;
            this.planned = false;
          }
          if (
            this.batch &&
            typeof row.createdAt === "number" &&
            Number.isSafeInteger(row.createdAt) &&
            row.createdAt >= 0
          ) {
            this.created.set(row.key, row.createdAt);
          }
          this.listed.set(row.key, activity);
        }
      }
    } else if (
      name === "knowledge_plan_conversations" &&
      !error &&
      Array.isArray(data.pending) &&
      Array.isArray(data.covered)
    ) {
      if (!data.pending.every((key) => typeof key === "string" && this.listed.has(key))) {
        return;
      }
      this.planned = true;
      if (
        this.batch &&
        !this.more &&
        typeof data.remaining === "number" &&
        typeof data.coveredCount === "number" &&
        data.pending.filter((key) => !this.pending.has(key)).length +
          data.remaining +
          data.coveredCount +
          (this.pending.size - (this.snapshot?.start ?? 0)) ===
          this.snapshot?.sources.length
      ) {
        this.remaining = data.remaining;
      }
      for (const key of data.pending) {
        if (typeof key === "string" && !this.pending.has(key)) {
          this.covered.delete(key);
          this.pending.set(key, this.listed.get(key));
        }
      }
      for (const value of Array.isArray(data.previousCursors) ? data.previousCursors : []) {
        const cursor = asOptionalRecord(value);
        if (
          typeof cursor?.sessionKey === "string" &&
          this.pending.has(cursor.sessionKey) &&
          typeof cursor.through === "number" &&
          Number.isSafeInteger(cursor.through)
        ) {
          this.previousCursors.set(cursor.sessionKey, {
            through: cursor.through,
            recoverBoundary: cursor.recoverBoundary === true,
          });
        }
      }
      for (const value of data.covered) {
        const row = asOptionalRecord(value);
        if (typeof row?.sessionKey !== "string" || typeof row.through !== "number") {
          continue;
        }
        const updatedAt = this.listed.get(row.sessionKey);
        if (
          !this.pending.has(row.sessionKey) &&
          updatedAt !== undefined &&
          row.updatedAt === updatedAt
        ) {
          this.covered.set(row.sessionKey, row.through);
          this.incompleteHistory.delete(row.sessionKey);
        }
      }
    } else if (name === "sessions_history") {
      if (
        data.status === "error" &&
        typeof data.error === "string" &&
        data.error.startsWith("No session found: ")
      ) {
        const key = data.error.slice("No session found: ".length);
        if (this.listed.has(key)) {
          this.missing.add(key);
          this.incompleteHistory.delete(key);
        }
      } else if (
        !error &&
        data.view === undefined &&
        typeof data.sessionKey === "string" &&
        this.listed.has(data.sessionKey) &&
        Array.isArray(data.messages)
      ) {
        const key = data.sessionKey;
        if (
          this.exhausted.has(key) ||
          (this.batch && (this.emptyHistory.has(key) || this.missing.has(key)))
        ) {
          return;
        }
        if (data.offset === 0) {
          this.completeHistory.delete(key);
          this.readThrough.delete(key);
          this.nextHistoryOffset.delete(key);
          this.emptyHistory.delete(key);
          this.historyMessages.delete(key);
        }
        if (data.offset !== (this.nextHistoryOffset.get(key) ?? 0) || data.windowReset === true) {
          return;
        }
        if (
          data.contentTruncated === true ||
          (data.truncated === true && data.contentTruncated !== false)
        ) {
          this.incompleteHistory.add(key);
          return;
        }
        this.incompleteHistory.delete(key);
        if (
          data.hasMore === true &&
          typeof data.nextOffset === "number" &&
          data.nextOffset > data.offset
        ) {
          this.nextHistoryOffset.set(key, data.nextOffset);
        } else if (data.hasMore === false) {
          this.completeHistory.add(key);
        } else {
          return;
        }
        if (data.messages.length > 0) {
          this.historyMessages.add(key);
          this.emptyHistory.delete(key);
        } else if (!data.hasMore && !this.historyMessages.has(key)) {
          this.emptyHistory.add(key);
        }
        for (const message of data.messages) {
          const stamp = asOptionalRecord(message)?.timestamp;
          if (typeof stamp === "number" && Number.isSafeInteger(stamp)) {
            this.readThrough.set(
              data.sessionKey,
              Math.max(stamp, this.readThrough.get(data.sessionKey) ?? 0),
            );
          }
        }
      }
    } else if (
      name === "knowledge_finish_conversation" &&
      !error &&
      typeof data.sessionKey === "string" &&
      typeof data.through === "number" &&
      data.state === "published" &&
      Array.isArray(data.items) &&
      data.items.some((item) => asOptionalRecord(item)?.key === "checkpoint")
    ) {
      if (data.through === this.readThrough.get(data.sessionKey)) {
        if (!this.published.has(data.sessionKey) && !data.alreadyPublished) {
          this.learned++;
        }
        this.published.set(data.sessionKey, data.through);
      }
    }
  }

  historyAfter(key: string): number | undefined {
    return this.previousCursors.get(key)?.through;
  }

  recoverBoundary(key: string, offset: number): boolean {
    // A clipped page leaves its offset pending for the same-offset replacement read.
    return (
      this.previousCursors.get(key)?.recoverBoundary === true &&
      (offset === 0 ||
        (this.nextHistoryOffset.get(key) === offset &&
          !this.historyMessages.has(key) &&
          !this.completeHistory.has(key)))
    );
  }

  recoveryExhausted(key: string, offset: number) {
    if (this.batch && this.pending.has(key) && offset === (this.nextHistoryOffset.get(key) ?? 0)) {
      this.completeHistory.delete(key);
      this.readThrough.delete(key);
      this.exhausted.add(key);
      this.incompleteHistory.add(key);
    }
  }

  resumeAfterRefresh() {
    this.snapshot = undefined;
  }

  inventory() {
    if (!this.batch) {
      return undefined;
    }
    if (this.more) {
      throw new Error("Finish sessions_list pagination before planning the batch.");
    }
    if (!this.snapshot) {
      const sources = [];
      let unavailable = 0;
      for (const [sessionKey, updatedAt] of this.listed) {
        if (this.pending.has(sessionKey)) {
          continue;
        }
        if (
          sessionKey.length <= 512 &&
          /^\S+$/.test(sessionKey) &&
          updatedAt !== undefined &&
          Number.isSafeInteger(updatedAt) &&
          updatedAt >= 0
        ) {
          const createdAt = this.created.get(sessionKey);
          sources.push({
            sessionKey,
            updatedAt,
            ...(createdAt !== undefined ? { createdAt } : {}),
          });
        } else {
          unavailable++;
        }
      }
      this.unavailable = unavailable;
      this.snapshot = { sources, unavailable, start: this.pending.size };
    }
    const outstanding: string[] = [];
    let batchLimit = this.batch;
    for (const key of this.pending.keys()) {
      if (
        this.published.has(key) ||
        (!this.emptyHistory.has(key) && !this.missing.has(key) && !this.exhausted.has(key))
      ) {
        batchLimit--;
        if (!this.published.has(key)) {
          outstanding.push(key);
        }
      }
    }
    return {
      sources: this.snapshot.sources,
      outstanding,
      unavailable: this.snapshot.unavailable,
      offset: this.pending.size - this.snapshot.start,
      batchLimit: Math.max(0, batchLimit),
    };
  }

  isListedAt(key: string, updatedAt: number): boolean {
    return (
      this.listed.has(key) &&
      (this.listed.get(key) === undefined || this.listed.get(key) === updatedAt)
    );
  }

  publicationWindow(key: string, through: number): number | "covered" | undefined {
    if (this.covered.get(key) === through) {
      return "covered";
    }
    if (
      (this.batch > 0 && this.published.size >= this.batch && !this.published.has(key)) ||
      !this.pending.has(key) ||
      this.missing.has(key) ||
      this.emptyHistory.has(key) ||
      !this.completeHistory.has(key) ||
      this.readThrough.get(key) !== through
    ) {
      throw new Error(
        "No complete read of this planned source matches the proposed checkpoint. Nothing was published.",
      );
    }
    return this.pending.get(key);
  }

  get trackingBatch() {
    return this.batch > 0 && !this.explicitPages;
  }

  formatReport = (text: string): string | undefined => {
    if (!this.trackingBatch) {
      return undefined;
    }
    const status = scribeStatusLine(text);
    if (!status || /^scribe status\s*:\s*failed\b/i.test(status)) {
      return undefined;
    }
    let unfinished = 0;
    let skipped = 0;
    let incomplete = this.unavailable;
    for (const key of this.pending.keys()) {
      if (this.published.has(key)) {
        continue;
      }
      if (this.emptyHistory.has(key) || this.missing.has(key)) {
        skipped++;
      } else if (this.incompleteHistory.has(key)) {
        incomplete++;
      } else {
        unfinished++;
      }
    }
    const state =
      unfinished || incomplete || /^scribe status\s*:\s*needs[ -]attention\b/i.test(status)
        ? "needs attention"
        : "on";
    const deferred =
      this.remaining === undefined ? "" : `, ${this.remaining + unfinished} remaining`;
    const scope = this.visibility ? ` (visibility: ${this.visibility})` : "";
    return `Scribe status: ${state} — ${this.learned} learned, ${skipped} skipped, ${incomplete} incomplete${deferred}${scope}`;
  };

  checkReply(finalText: string) {
    const { text } = prepareAgentRunTerminalReply({ rawText: finalText });
    const status = scribeStatusLine(text);
    if (status && /^scribe status\s*:\s*failed\b/i.test(status)) {
      return undefined;
    }
    return this.check(
      /^scribe status\s*:\s*needs[ -]attention\b/i.test(status ?? ""),
      this.trackingBatch && (!status || text.trim() !== this.formatReport(text)),
    );
  }

  check(allowIncomplete = false, missingReport = false): string | undefined {
    if (!this.batch && allowIncomplete && !this.incompleteHistory.size) {
      return undefined;
    }
    let hint: string | undefined;
    if (this.more) {
      hint = `Finish the in-scope sessions_list pagination from offset ${this.listOffset} before ending.`;
    } else if (!this.planned) {
      hint =
        "Call knowledge_plan_conversations for the eligible rows from your in-scope session list before ending.";
    } else {
      for (const key of (this.remaining !== undefined ? this.pending : this.listed).keys()) {
        if (this.missing.has(key) || this.covered.has(key)) {
          continue;
        }
        if (!this.pending.has(key)) {
          hint =
            "The plan has not accounted for every scoped list row. Compare the original settings and checkpoint; submit the unplanned eligible rows with knowledge_plan_conversations. Never read outside the selected scope.";
          break;
        }
        if (this.incompleteHistory.has(key) || this.emptyHistory.has(key)) {
          continue;
        }
        const through = this.readThrough.get(key);
        if (through === undefined || !this.completeHistory.has(key)) {
          hint =
            "Call sessions_history on the next unread planned source: " +
            JSON.stringify(key) +
            " with offset " +
            (this.nextHistoryOffset.get(key) ?? 0) +
            ". Do not retry the vanished source.";
          break;
        }
        if (this.published.get(key) !== through) {
          hint =
            "The readable source " +
            JSON.stringify(key) +
            " does not have a published checkpoint for its last read. Finish its window with knowledge_finish_conversation, or report the genuine failure. Do not repeat completed writes.";
          break;
        }
      }
    }
    const inventory = !hint && this.batch ? this.inventory() : undefined;
    if (!hint && this.remaining && inventory?.batchLimit) {
      hint = `Skipped histories left slots open with ${this.remaining} remaining. Call knowledge_plan_conversations with sources: [] to refill this batch before ending.`;
    }
    if (!hint && inventory?.unavailable && !allowIncomplete) {
      hint = `Count ${inventory.unavailable} listed chats with missing or invalid metadata as incomplete. Keep their checkpoints unchanged and end with Scribe status: needs attention.`;
    }
    const retry = this.batch && [...this.incompleteHistory].find((key) => !this.exhausted.has(key));
    if (!hint && retry) {
      hint = `Retry ${JSON.stringify(retry)} at offset ${this.nextHistoryOffset.get(retry) ?? 0} with conversationOnly: true, limit: 1, maxChars: 64000 before reporting incomplete.`;
    }
    if (!hint && this.incompleteHistory.size && !allowIncomplete) {
      hint =
        "Some planned histories are incomplete. Retry each affected offset once with conversationOnly: true, limit: 1, maxChars: 64000 if not already tried. Keep unresolved checkpoints unchanged and end with Scribe status: needs attention and counts of learned, skipped and incomplete conversations. Do not report incomplete sources as learned.";
    }
    if (!hint && missingReport) {
      hint = `Report this completed batch with Scribe status: ${allowIncomplete ? "needs attention" : "on"} and counts of conversations learned, skipped, incomplete and ${this.remaining ?? 0} remaining. Do not repeat writes.`;
    }
    if (!hint) {
      return undefined;
    }
    this.stalls = this.lastHint === hint ? this.stalls + 1 : 1;
    this.lastHint = hint;
    if (this.stalls > 2) {
      this.failure =
        "Scribe status: failed — the run stopped with planned source work still unverified.";
    }
    return hint;
  }
}

export function createConversationScribeToolBindings(
  getWork: () => ConversationScribeWork | undefined,
) {
  return {
    knowledge_conversation_recover_boundary: (key: string, offset: number) =>
      getWork()?.recoverBoundary(key, offset),
    knowledge_conversation_history_after: (key: string) => getWork()?.historyAfter(key),
    knowledge_conversation_exhausted: (key: string, offset: number) =>
      getWork()?.recoveryExhausted(key, offset),
    knowledge_conversation_inventory: () => getWork()?.inventory(),
    knowledge_conversation_compact: (details: unknown) => {
      const work = getWork();
      if (!work?.batch) {
        return false;
      }
      work.observe("sessions_list", { details }, false);
      return true;
    },
    knowledge_plan_conversations: (key: string, updatedAt: number) =>
      getWork()?.isListedAt(key, updatedAt) ?? true,
    knowledge_finish_conversation: (key: string, through: number) =>
      getWork()?.publicationWindow(key, through),
  };
}
