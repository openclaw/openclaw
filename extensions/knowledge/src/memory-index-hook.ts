import { lstat } from "node:fs/promises";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { Check } from "typebox/value";
import { memoryPrincipal } from "./access.js";
import { safeRoot } from "./files.js";
import type { MemoryCallerContext } from "./memory-provider-types.js";
import { SearchInput, type FullHit } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import type { Stores } from "./stores.js";

type SessionAuthority = Extract<MemoryCallerContext["authority"], { kind: "session" }>;
/** The before_prompt_build context fields the index reads. */
export type HookContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  sandboxed?: boolean;
  memoryAudience?: SessionAuthority["audience"];
  assertMemoryAudienceCurrent?: () => void;
  hookInvocation?: Readonly<{ assertActive(): void }>;
};

/** The index cutoff: the first retained message's timestamp. It is the session's
 * first turn until compaction, then the compaction summary, so the rendered index
 * stays byte-stable between those points. A first turn with no history uses now;
 * its next turn moves the cutoff back to that turn's own message (accepted: a
 * record saved in that gap changes the index once). */
export function memoryIndexCutoff(messages: readonly unknown[], now: number): number {
  const first = messages.find(
    (m): m is { timestamp: unknown } => typeof m === "object" && m !== null && "timestamp" in m,
  );
  const at =
    typeof first?.timestamp === "number"
      ? first.timestamp
      : typeof first?.timestamp === "string"
        ? Date.parse(first.timestamp)
        : Number.NaN;
  return Number.isFinite(at) ? Math.min(at, now) : now;
}

// Rendered indexes pinned per session incarnation, store binding and cutoff.
// Edits keep a record's recorded_at, so re-rendering current records could
// change the system prompt between turns; the pin keeps it byte-stable until
// compaction or a new session moves the cutoff. Authority is still checked live
// on every turn before a pinned text is reused. A Gateway restart or plugin
// reload starts with no pins and re-renders once, including mid-turn when a
// reload hands a running turn over (accepted: one prefix change per reload).
const MAX_PINNED_INDEXES = 512;
const pinnedIndexes = new Map<string, string>();

function pinIndex(key: string, text: string): void {
  pinnedIndexes.set(key, text);
  if (pinnedIndexes.size > MAX_PINNED_INDEXES) {
    pinnedIndexes.delete(pinnedIndexes.keys().next().value!);
  }
}

// Builds the provider-style caller context from the host-resolved hook audience.
function callerContext(ctx: HookContext): MemoryCallerContext | undefined {
  const audience = ctx.memoryAudience;
  if (!ctx.sessionKey || ctx.sandboxed || !audience) {
    return undefined;
  }
  return {
    authority: {
      kind: "session",
      sessionKey: ctx.sessionKey,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      sandboxed: false,
      audience,
    },
    assertCurrent() {
      ctx.hookInvocation?.assertActive();
      ctx.assertMemoryAudienceCurrent?.();
    },
  };
}

/** Opens the private partition for a session that reads it (the owner's audience,
 * or a conversation the owner granted read access), or undefined for any other
 * session or when the agent has no provisioned store. Shared by the standing
 * index and the recall gate. */
export async function openPrivatePartition(stores: Stores, ctx: HookContext) {
  const context = callerContext(ctx);
  if (!context || !ctx.agentId) {
    return undefined;
  }
  // Grants live in the registry; the first turn after a restart waits for it.
  await stores.ensure();
  const principal = memoryPrincipal(context, ctx.agentId, false, "default", stores.grantFor);
  // An ungranted conversation gets nothing. A grant made or revoked mid-session
  // changes the prompt on the next turn: the owner's change is the invalidation.
  if (!principal().sessionPrivate) {
    return undefined;
  }
  // Reading never provisions: an agent without a store has nothing to read.
  const opened = await stores.open(principal, { provision: false });
  if (opened.kind !== "ready") {
    return undefined;
  }
  // A grant revoked while the store opened pins a conversation principal; only
  // a principal pinned to the private partition may read it here.
  if (opened.access.scope.visibility !== "private") {
    return undefined;
  }
  return opened;
}

/** Reads the rendered standing index for a session that reads the private
 * partition, or "" otherwise. Conversation partitions have no standing index. */
export async function readMemoryIndex(
  stores: Stores,
  ctx: HookContext,
  asOf: number,
): Promise<string> {
  const opened = await openPrivatePartition(stores, ctx);
  if (!opened) {
    return "";
  }
  const { runtime, access, binding } = opened;
  // A binding can move to a different physical store (share, then use own), so the
  // vault identity keys the pin too.
  const key = JSON.stringify([
    ctx.agentId,
    ctx.sessionKey,
    ctx.sessionId ?? null,
    binding,
    runtime.vaultId,
    asOf,
  ]);
  const pinned = pinnedIndexes.get(key);
  if (pinned !== undefined) {
    access.assertCurrent();
    return pinned;
  }
  const result = await runtime.enqueue(access.assertCurrent, () =>
    runtime.client.call("memoryIndex", access, { asOf }),
  );
  access.assertCurrent();
  pinIndex(key, result.text);
  return result.text;
}

/** Compare retained source bytes, so a genuine correction back to an old value can still qualify. */
async function workspaceCopy(hits: FullHit[], workspaceDir: string, mtimeMs: number) {
  if (hits.length !== 2 || hits.some((hit) => !hit.evidence.length || hit.evidenceTruncated)) {
    return undefined;
  }
  const note = await safeRoot(workspaceDir)
    .then((dir) => dir.read("MEMORY.md"))
    .catch(() => undefined);
  if (!note || note.stat.mtimeMs !== mtimeMs) {
    return undefined;
  }
  const text = note.buffer.toString("utf8");
  const hashes = new Set([digest(text)]);
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").trim();
    if (line) {
      hashes.add(digest(line));
    }
  }
  const copies = hits.filter((hit) =>
    hit.evidence.every((citation) => hashes.has(citation.sha256)),
  );
  return copies.length === 1 ? copies[0] : undefined;
}

/** Appends the standing Knowledge index to private-partition sessions' system prompt.
 * Failures omit the index; they never block the turn. */
export function registerMemoryIndexHook(api: OpenClawPluginApi, stores: Stores): void {
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      const authority = ctx.toolAuthority;
      const query = (event.currentUserMessage ?? event.prompt).trim();
      if (
        event.continuity?.state !== "fresh" ||
        ctx.trigger !== "user" ||
        ctx.memoryAudience?.kind !== "owner-private" ||
        ctx.sandboxed ||
        !ctx.workspaceMemoryPath ||
        !Check(SearchInput.properties.query, query) ||
        !authority?.routeForPluginTool?.("knowledge", "knowledge_grep")
      ) {
        return undefined;
      }
      const route = authority.routeForPluginTool("knowledge", "knowledge_record");
      if (!route) {
        return undefined;
      }
      const file = await lstat(ctx.workspaceMemoryPath).catch(() => undefined);
      if (!file?.isFile()) {
        return undefined;
      }
      const opened = await openPrivatePartition(stores, ctx);
      if (!opened) {
        return undefined;
      }
      const { runtime, access } = opened;
      const found = await runtime.enqueue(access.assertCurrent, () =>
        runtime.client.call("search", access, {
          query,
          kind: "claim",
          mode: "any",
          timeField: "recorded_at",
          since: file.mtime.toISOString(),
          limit: 2,
        }),
      );
      // A verbatim cited passage is supplied material, wherever the user places it in the request.
      const passages = query.match(/"[^"]+"|“[^”]+”|«[^»]+»|‘[^’]+’|'[^']+'/gu) ?? [];
      const supplied = new Set(passages.map((passage) => digest(passage.slice(1, -1).trim())));
      const quoted = found.hits.filter((hit) =>
        hit.evidence.some((source) => supplied.has(source.sha256)),
      );
      const canReadWorkspace = authority.allows("read");
      const copy =
        !quoted.length && canReadWorkspace
          ? await workspaceCopy(found.hits, path.dirname(ctx.workspaceMemoryPath), file.mtimeMs)
          : undefined;
      authority.assertActive();
      const candidates = quoted.length ? quoted : found.hits.filter((hit) => hit !== copy);
      const ids = candidates.map(({ record }) => record.id);
      if (!ids.length) {
        return undefined;
      }
      const deferred = route === "dispatch";
      const tool = deferred
        ? "dispatch_action"
        : typeof route === "object"
          ? "exec"
          : "knowledge_record";
      const inputs = ids.map((id) => {
        const args = { id, includeEvidence: true };
        return JSON.stringify(
          deferred
            ? { id: "openclaw:knowledge:knowledge_record", args }
            : typeof route === "object"
              ? { code: `return await ${route.callableName}(${JSON.stringify(args)})` }
              : args,
        );
      });
      if (quoted.length) {
        const reads = inputs.map((input) => `${tool} ${input}`).join(" and ");
        return {
          prependContext: `The quoted passage is supplied task material. Translate or rewrite it directly if requested. If the user asks for its source, read the matching evidence with ${reads} and report its attribution. Leave memory and workspace files alone unless the user separately asks for a change.`,
        };
      }
      const intro =
        "Knowledge found a saved claim related to this request. For factual recall, inspect";
      if (found.hits.length === 1 && canReadWorkspace) {
        const workspaceArgs = JSON.stringify({ path: ctx.workspaceMemoryPath });
        const workspaceRead =
          typeof route === "object"
            ? `exec ${JSON.stringify({ code: `return await read(${workspaceArgs})` })}`
            : `read ${workspaceArgs}`;
        return {
          appendContext: `${intro} record ${ids[0]} alongside the workspace entry before answering. Check the sources in this tool step: ${tool} ${inputs[0]} and ${workspaceRead}. Compare the passages about this fact. When the owner corrects the same fact, answer with the corrected value alone unless the owner says both values apply. A later change in either source overrides an earlier account even if the earlier account was filed more recently. Keep unrelated facts separate and leave the records alone.`,
        };
      }
      const read = inputs
        .map((input) => `${deferred ? "If deferred, call" : "Call"} ${tool} with ${input}.`)
        .join(" ");
      const compare =
        ids.length > 1
          ? " Read both cited passages. If one repeats the workspace value and the other corrects the same fact, use the correction. Honor an explicit later reversal in the source."
          : "";
      return {
        appendContext: `${intro} ${ids.length > 1 ? "both records" : "record"} ${ids.join(" and ")} before answering. ${read}${compare} Compare the dates and changes described in the original sources. Use the saved correction when it updates the same fact in MEMORY.md. Use the workspace fact when the record concerns another subject or describes an earlier state the note explicitly replaces. Read existing claims without saving them again.`,
      };
    },
    { requiresToolAuthority: "after-prefilter" },
  );
  api.on("before_prompt_build", async (event, ctx) => {
    try {
      const text = await readMemoryIndex(
        stores,
        ctx,
        memoryIndexCutoff(event.messages, Date.now()),
      );
      return text ? { appendSystemContext: text } : undefined;
    } catch (error) {
      api.logger?.debug?.(`knowledge index omitted: ${String(error)}`);
      return undefined;
    }
  });
}
