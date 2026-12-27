import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { prepareAgentRunTerminalReply } from "./agent-run-terminal-reply.js";
import { isGatewayToolAllowedWithoutAction } from "./gateway-tool-policy.js";
import {
  conversationReadActivity,
  learningProgress,
  scribeStatusLine,
} from "./knowledge-scribe-scope.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { hasExactUserMessageExcerpt, isQuotableUserMessage } from "./tools/user-message-excerpt.js";

type ConversationWindow = {
  updatedAt: number | undefined;
  visits: number;
  state: "pending" | "covered" | "published" | "empty" | "missing" | "incomplete";
  cursor?: { through: number; recoverBoundary?: true };
  through?: number;
  nextOffset?: number;
  complete?: boolean;
  exhausted?: boolean;
  released?: boolean;
  hasMessages?: boolean;
  sources?: { user: boolean; text: string }[][];
};

const saveOnlyRetirement =
  "Nothing was published by this attempt. Retry knowledge_finish_conversation for this same window without replaces to save supported new lessons and the checkpoint. Leave existing claims unchanged and report skipped retirement; this save-only path does not require a failed Scribe status.";

function validActivity(updatedAt: number | undefined): updatedAt is number {
  return updatedAt !== undefined && Number.isSafeInteger(updatedAt) && updatedAt >= 0;
}

function outstanding(window: ConversationWindow) {
  return window.state === "pending" || (window.state === "incomplete" && !window.exhausted);
}

export class ConversationScribeWork {
  private readonly created = new Map<string, number>();
  private readonly listed = new Map<string, number | undefined>();
  private readonly windows = new Map<string, ConversationWindow>();
  private published = 0;
  private learned = 0;
  private refreshed = 0;
  private planned = false;
  private remaining?: number;
  private snapshot?: {
    sources: { sessionKey: string; updatedAt: number; createdAt?: number }[];
    unavailable: number;
    offset: number;
  };
  private more = true;
  private listOffset = 0;
  private readonly seen = new Map<string, boolean>();
  private uncertain = false;
  readonly inventoryScan = {};
  explicitPages = false;
  private visibility?: "self" | "tree";
  private unavailable = 0;
  private readonly deferred = new Set<string>();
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

  validatePage(offset: unknown, fullInventory: unknown, archived: unknown) {
    if (offset !== this.listOffset) {
      throw new Error(`Continue the conversation inventory from offset ${this.listOffset}.`);
    }
    if (!fullInventory || archived !== (this.activeOnly ? false : "all")) {
      throw new Error(
        `Use the same sessions_list filters for every page: this agent, archived: ${this.activeOnly ? "false" : '"all"'}, excludeSubagents: true and no other filters.`,
      );
    }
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
      const inventoryPage = this.batch && typeof data.listOffset === "number";
      if (inventoryPage) {
        this.validatePage(data.listOffset, data.fullInventory, data.archived);
        if (data.listOffset === 0) {
          this.seen.clear();
          this.uncertain = false;
        }
        this.uncertain ||= data.unstable === true;
      }
      this.listOffset = typeof data.nextOffset === "number" ? data.nextOffset : 0;
      this.explicitPages = false;
      this.more = data.hasMore === true;
      const ownJob = parseCronRunScopeSuffix(this.sessionKey).baseSessionKey;
      for (const value of data.sessions) {
        const row = asOptionalRecord(value);
        if (inventoryPage && typeof row?.key === "string") {
          this.uncertain ||= this.seen.has(row.key);
          this.seen.set(row.key, false);
        }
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
          if (!this.listed.has(row.key) || this.listed.get(row.key) !== activity) {
            this.invalidatePlan();
          }
          if (
            this.batch &&
            typeof row.createdAt === "number" &&
            Number.isSafeInteger(row.createdAt) &&
            row.createdAt >= 0
          ) {
            this.created.set(row.key, row.createdAt);
          }
          if (inventoryPage) {
            this.seen.set(row.key, true);
          }
          this.listed.set(row.key, activity);
        }
      }
      if (inventoryPage && data.hasMore === false) {
        for (const key of this.listed.keys()) {
          const window = this.windows.get(key);
          if (
            window &&
            outstanding(window) &&
            (!this.seen.get(key) || !validActivity(this.listed.get(key)))
          ) {
            window.released = true;
          }
          if (!this.seen.get(key)) {
            this.invalidatePlan();
            this.listed.delete(key);
            this.created.delete(key);
          }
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
      const selected = data.pending.filter((key: string) => {
        const current = this.windows.get(key);
        return !current || (!outstanding(current) && current.updatedAt !== this.listed.get(key));
      });
      if (this.batch && this.snapshot && !this.more) {
        if (
          typeof data.remaining !== "number" ||
          typeof data.coveredCount !== "number" ||
          selected.length + data.remaining + data.coveredCount + this.snapshot.offset !==
            this.snapshot.sources.length
        ) {
          return;
        }
        this.snapshot.offset += selected.length;
        this.remaining = data.remaining;
      }
      this.planned = true;
      for (const key of selected) {
        const visits = (this.windows.get(key)?.visits ?? 0) + 1;
        this.windows.set(key, { updatedAt: this.listed.get(key), visits, state: "pending" });
      }
      for (const value of Array.isArray(data.previousCursors) ? data.previousCursors : []) {
        const cursor = asOptionalRecord(value);
        const window =
          typeof cursor?.sessionKey === "string" && this.windows.get(cursor.sessionKey);
        if (
          window &&
          outstanding(window) &&
          typeof cursor?.through === "number" &&
          Number.isSafeInteger(cursor.through)
        ) {
          window.cursor = {
            through: cursor.through,
            ...(cursor.recoverBoundary === true ? { recoverBoundary: true } : {}),
          };
        }
      }
      for (const value of data.covered) {
        const row = asOptionalRecord(value);
        if (typeof row?.sessionKey !== "string" || typeof row.through !== "number") {
          continue;
        }
        const updatedAt = this.listed.get(row.sessionKey);
        if (updatedAt !== undefined && row.updatedAt === updatedAt) {
          const visits = this.windows.get(row.sessionKey)?.visits ?? 0;
          this.windows.set(row.sessionKey, {
            updatedAt,
            visits,
            state: "covered",
            through: row.through,
          });
        }
      }
    } else if (name === "sessions_history") {
      if (
        data.status === "error" &&
        typeof data.error === "string" &&
        data.error.startsWith("No session found: ")
      ) {
        const window = this.windows.get(data.error.slice("No session found: ".length));
        if (window && outstanding(window)) {
          window.state = "missing";
        }
        return;
      }
      const window = typeof data.sessionKey === "string" && this.windows.get(data.sessionKey);
      if (!window || data.view !== undefined) {
        return;
      }
      const reset = data.windowReset === true;
      if (reset && window.state === "incomplete") {
        window.state = "pending";
        window.exhausted = false;
      }
      if (!outstanding(window) || (!reset && error)) {
        return;
      }
      if (reset || data.offset === 0) {
        window.complete = false;
        window.through = undefined;
        window.nextOffset = undefined;
        window.hasMessages = false;
        window.sources = [];
      }
      if (reset || !Array.isArray(data.messages)) {
        return;
      }
      if (data.offset !== (window.nextOffset ?? 0)) {
        return;
      }
      if (
        data.contentTruncated === true ||
        (data.truncated === true && data.contentTruncated !== false)
      ) {
        window.state = "incomplete";
        return;
      }
      const read = conversationReadActivity.get(data);
      const activity = read?.activity;
      if (
        this.batch &&
        (read?.scan !== this.inventoryScan ||
          read.activity === null ||
          (data.offset !== 0 && read.activity !== window.updatedAt))
      ) {
        window.state = "incomplete";
        window.exhausted = true;
        return;
      }
      if (
        data.offset === 0 &&
        typeof activity === "number" &&
        typeof data.sessionKey === "string"
      ) {
        window.updatedAt = activity;
        if (activity === this.listed.get(data.sessionKey)) {
          this.deferred.delete(data.sessionKey);
        }
      }
      window.state = "pending";
      if (
        data.hasMore === true &&
        typeof data.nextOffset === "number" &&
        data.nextOffset > data.offset
      ) {
        window.nextOffset = data.nextOffset;
      } else if (data.hasMore === false) {
        window.complete = true;
      } else {
        return;
      }
      window.hasMessages ||= data.messages.length > 0;
      if (window.complete && !window.hasMessages) {
        window.state = "empty";
      }
      const sources: { user: boolean; text: string }[] = [];
      for (const message of data.messages) {
        const row = asOptionalRecord(message);
        const stamp = row?.timestamp;
        if (typeof stamp === "number" && Number.isSafeInteger(stamp)) {
          window.through = Math.max(stamp, window.through ?? 0);
          if (
            stamp > (window.cursor?.through ?? -1) &&
            (row?.role === "user" || row?.role === "assistant")
          ) {
            const text = extractTextFromChatContent(row.content, { normalizeText: (s) => s });
            if (text) {
              sources.push({
                user:
                  row.role === "user" &&
                  isQuotableUserMessage(
                    { ...row, role: "user", content: text, timestamp: stamp },
                    "conversation-history",
                  ),
                text,
              });
            }
          }
        }
      }
      window.sources?.push(sources);
    } else if (
      name === "knowledge_finish_conversation" &&
      !error &&
      typeof data.sessionKey === "string" &&
      typeof data.through === "number" &&
      data.state === "published" &&
      Array.isArray(data.items) &&
      data.items.some((item) => asOptionalRecord(item)?.key === "checkpoint")
    ) {
      const window = this.windows.get(data.sessionKey);
      if (window?.state === "pending" && window.complete && data.through === window.through) {
        delete window.released;
        window.state = "published";
        window.sources = undefined;
        if (window.updatedAt !== this.listed.get(data.sessionKey)) {
          this.invalidatePlan();
        }
        this.published++;
        if (!data.alreadyPublished) {
          this.learned++;
        } else if (asOptionalRecord(data.checkpointReceipt)?.state === "published") {
          this.refreshed++;
        }
      }
    }
  }

  historyAfter(key: string, result?: object) {
    const activity = this.listed.get(key);
    if (result && this.batch) {
      conversationReadActivity.set(result, {
        scan: this.inventoryScan,
        activity: validActivity(activity) ? activity : null,
      });
    }
    return this.windows.get(key)?.cursor?.through;
  }

  recoverBoundary(key: string, offset: number): boolean {
    const window = this.windows.get(key);
    return (
      window?.cursor?.recoverBoundary === true &&
      (offset === 0 || (window.nextOffset === offset && !window.hasMessages && !window.complete))
    );
  }

  recoveryExhausted(key: string, offset: number) {
    const window = this.windows.get(key);
    if (this.batch && window && outstanding(window) && offset === (window.nextOffset ?? 0)) {
      window.exhausted = true;
      window.state = "incomplete";
    }
  }

  private invalidatePlan() {
    this.snapshot = undefined;
    this.remaining = undefined;
    this.planned = false;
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
    let slots = this.batch - this.published;
    for (const [key, window] of this.windows) {
      if (!window.released && outstanding(window)) {
        if (slots > 0) {
          slots--;
        } else {
          window.released = true;
          this.deferred.delete(key);
        }
      }
    }
    for (const [key, window] of this.windows) {
      if (!window.released || slots <= 0) {
        continue;
      }
      const updatedAt = this.listed.get(key);
      if (!validActivity(updatedAt)) {
        continue;
      }
      if (!window.complete && window.updatedAt !== updatedAt) {
        this.windows.set(key, {
          updatedAt,
          visits: window.visits,
          state: "pending",
          cursor: window.cursor,
        });
      } else {
        delete window.released;
      }
      slots--;
    }
    if (!this.snapshot) {
      const sources = [];
      let unavailable = 0;
      this.deferred.clear();
      for (const [sessionKey, updatedAt] of this.listed) {
        const window = this.windows.get(sessionKey);
        if (!validActivity(updatedAt)) {
          unavailable++;
          continue;
        }
        if (window) {
          if (window.released || window.updatedAt === updatedAt) {
            continue;
          }
          if (outstanding(window) || window.visits >= 2) {
            this.deferred.add(sessionKey);
            continue;
          }
        }
        if (sessionKey.length <= 512 && /^\S+$/.test(sessionKey)) {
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
      this.snapshot = { sources, unavailable, offset: 0 };
    }
    const pending = [];
    const previousCursors = [];
    for (const [sessionKey, window] of this.windows) {
      if (this.listed.has(sessionKey) && !window.released && outstanding(window)) {
        pending.push(sessionKey);
        if (window.cursor) {
          previousCursors.push({ sessionKey, ...window.cursor });
        }
      }
    }
    return {
      sources: this.snapshot.sources,
      outstanding: pending,
      previousCursors,
      unavailable: this.snapshot.unavailable,
      offset: this.snapshot.offset,
      batchLimit: Math.max(0, slots),
    };
  }

  isListedAt(key: string, updatedAt: number): boolean {
    return (
      this.listed.has(key) &&
      (this.listed.get(key) === undefined || this.listed.get(key) === updatedAt)
    );
  }

  publicationWindow(
    key: string,
    through: number,
    corrections: string[] = [],
  ): number | { listedAt: number; citations: string[] } | "covered" | undefined {
    const window = this.windows.get(key);
    if (
      (window?.state === "covered" || window?.state === "published") &&
      window.through === through
    ) {
      return "covered";
    }
    if (
      !this.listed.has(key) ||
      (this.batch > 0 && this.published >= this.batch) ||
      window?.released ||
      window?.state !== "pending" ||
      !window.complete ||
      window.through !== through
    ) {
      throw new Error(
        "No complete read of this planned source matches the proposed checkpoint. Nothing was published.",
      );
    }
    if (corrections.length) {
      const messages = window.sources?.toReversed().flat() ?? [];
      const transcript = messages.map(({ text }) => text).join("\n\n");
      let offset = 0;
      const starts = messages.map(({ text }) => {
        const start = offset;
        offset += text.length + 2;
        return start;
      });
      const quotes = [...new Set(corrections)];
      const matches = quotes.map((excerpt) =>
        messages.flatMap((message, index) => {
          const reply = message.text.trim();
          const suffix = "\n\n" + reply;
          const contextual =
            Boolean(reply) &&
            excerpt.endsWith(suffix) &&
            hasExactUserMessageExcerpt(
              transcript.slice(0, starts[index]),
              excerpt.slice(0, -suffix.length),
            );
          if (!contextual && !hasExactUserMessageExcerpt(message.text, excerpt)) {
            return [];
          }
          let start = index;
          while (start > 0) {
            start--;
            if (messages[start]!.user) {
              break;
            }
          }
          return [
            {
              user: message.user,
              citation: contextual
                ? excerpt
                : [...messages.slice(start, index).map(({ text }) => text), excerpt].join("\n\n"),
            },
          ];
        }),
      );
      if (matches.some((entries) => entries.length === 0)) {
        throw new Error(
          "A correction needs an exact quote from the new messages. Nothing was published.",
        );
      }
      if (matches.some((entries) => !entries.some(({ user }) => user))) {
        throw new Error(
          "Claim retirement requires an exact quote from a new user-written message, including an imported user message. " +
            saveOnlyRetirement,
        );
      }
      if (window.updatedAt === undefined) {
        return undefined;
      }
      const citations = matches.map((entries) => {
        const passages = [
          ...new Set(entries.filter(({ user }) => user).map(({ citation }) => citation)),
        ];
        if (passages.length !== 1) {
          throw new Error(
            "The correction quote matches more than one reply. Quote the proposal, a blank line, and the complete user reply to select its context. Nothing was published.",
          );
        }
        return passages[0]!;
      });
      const retained = new Map(quotes.map((quote, index) => [quote, citations[index]!]));
      return {
        listedAt: window.updatedAt,
        citations: corrections.map((quote) => retained.get(quote)!),
      };
    }
    return window.updatedAt;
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
    let released = 0;
    let unfinished = 0;
    let skipped = 0;
    let incomplete = this.unavailable;
    for (const [key, window] of this.windows) {
      if (!validActivity(this.listed.get(key))) {
        continue;
      }
      if (window.released) {
        released++;
        continue;
      }
      if (window.state === "empty" || window.state === "missing") {
        skipped++;
      } else if (window.state === "incomplete") {
        incomplete++;
      } else if (window.state === "pending") {
        unfinished++;
      }
    }
    const state =
      this.uncertain ||
      unfinished ||
      incomplete ||
      /^scribe status\s*:\s*needs[ -]attention\b/i.test(status)
        ? "needs attention"
        : "on";
    const remaining =
      this.remaining === undefined
        ? undefined
        : this.remaining + unfinished + this.deferred.size + released;
    const deferred = this.uncertain
      ? ", remaining unknown — the list changed during paging; retry next run"
      : remaining === undefined
        ? ""
        : `, ${remaining} remaining`;
    const scope = this.visibility ? ` (visibility: ${this.visibility})` : "";
    const refresh = this.refreshed ? `, ${this.refreshed} refreshed` : "";
    const report = `Scribe status: ${state} — ${this.learned} learned, ${skipped} skipped, ${incomplete} incomplete${deferred}${refresh}${scope}`;
    const progress = learningProgress.getStore();
    if (progress) {
      Object.assign(progress, {
        report,
        advanced: this.learned + this.refreshed > 0,
        remaining: this.uncertain ? undefined : remaining,
        incomplete,
      });
    }
    return report;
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
    const inventory = this.batch && !this.more && this.planned ? this.inventory() : undefined;
    const incomplete = [...this.windows].filter(
      ([key, window]) => this.listed.has(key) && !window.released && window.state === "incomplete",
    );
    if (!this.batch && allowIncomplete && !incomplete.length) {
      return undefined;
    }
    let hint: string | undefined;
    if (this.more) {
      hint = `Finish the in-scope sessions_list pagination from offset ${this.listOffset} before ending.`;
    } else if (!this.planned) {
      hint =
        "Call knowledge_plan_conversations for the eligible rows from your in-scope session list before ending.";
    } else {
      for (const key of this.listed.keys()) {
        const window = this.windows.get(key);
        if (this.remaining !== undefined && !window) {
          continue;
        }
        if (
          !window ||
          (this.remaining === undefined && window.updatedAt !== this.listed.get(key))
        ) {
          hint =
            "The plan has not accounted for every scoped list row. Compare the original settings and checkpoint; submit the unplanned eligible rows with knowledge_plan_conversations. Never read outside the selected scope.";
          break;
        }
        if (window.released || window.state !== "pending") {
          continue;
        }
        if (window.through === undefined || !window.complete) {
          hint =
            "Call sessions_history on the next unread planned source: " +
            JSON.stringify(key) +
            " with offset " +
            (window.nextOffset ?? 0) +
            ". Do not retry the vanished source.";
        } else {
          hint =
            "The readable source " +
            JSON.stringify(key) +
            " does not have a published checkpoint for its last read. Finish its window with knowledge_finish_conversation, or report the genuine failure. Do not repeat completed writes.";
        }
        break;
      }
    }
    if (!hint && this.remaining && inventory?.batchLimit) {
      hint = `Skipped histories left slots open with ${this.remaining} remaining. Call knowledge_plan_conversations with sources: [] to refill this batch before ending.`;
    }
    if (!hint && inventory?.unavailable && !allowIncomplete) {
      hint = `Count ${inventory.unavailable} listed chats with missing or invalid metadata as incomplete. Keep their checkpoints unchanged and end with Scribe status: needs attention.`;
    }
    const retry = this.batch && incomplete.find(([, window]) => !window.exhausted);
    if (!hint && retry) {
      hint = `Retry ${JSON.stringify(retry[0])} at offset ${retry[1].nextOffset ?? 0} with conversationOnly: true, limit: 1, maxChars: 64000 before reporting incomplete.`;
    }
    if (!hint && incomplete.length && !allowIncomplete) {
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
  config?: OpenClawConfig,
) {
  const gatewayRetirementAllowed = isGatewayToolAllowedWithoutAction("knowledge_supersede", config);
  return {
    knowledge_conversation_recover_boundary: (key: string, offset: number) =>
      getWork()?.recoverBoundary(key, offset),
    knowledge_conversation_history_after: (key: string, result: object) =>
      getWork()?.historyAfter(key, result),
    knowledge_conversation_exhausted: (key: string, offset: number) =>
      getWork()?.recoveryExhausted(key, offset),
    knowledge_conversation_scan: (
      offset: number,
      fullInventory: boolean,
      archived: boolean | "all",
    ) => {
      const work = getWork();
      if (!work?.batch) {
        return undefined;
      }
      work.validatePage(offset, fullInventory, archived);
      return work.inventoryScan;
    },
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
    knowledge_finish_conversation: (key: string, through: number, corrections?: string[]) => {
      const observed = getWork()?.publicationWindow(key, through, corrections);
      if (corrections?.length && observed !== "covered") {
        const assertAllowed = getGatewayToolCallerIdentity()?.assertToolAllowed;
        if (!assertAllowed) {
          throw new Error(
            "Claim retirement requires the run's admitted tool permissions. Nothing was published.",
          );
        }
        try {
          assertAllowed("knowledge_supersede");
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !==
              "knowledge_supersede is not allowed by this conversation's tool policy"
          ) {
            throw error;
          }
          throw new Error(
            "knowledge_supersede is not allowed by this conversation's tool policy. " +
              saveOnlyRetirement,
            { cause: error },
          );
        }
        if (!gatewayRetirementAllowed) {
          throw new Error("Gateway tool policy denies knowledge_supersede. " + saveOnlyRetirement);
        }
      }
      return observed;
    },
  };
}
