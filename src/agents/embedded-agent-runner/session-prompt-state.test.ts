import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { publishRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { prepareResolvedToolCall } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AssistantMessage } from "../../llm/types.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { bindAgentToolListingScope, bindAgentToolNodeInvocation } from "../agent-tool-metadata.js";
import type { CodeModeConfig } from "../code-mode-config.types.js";
import { runUntilCompleted } from "../code-mode.test-support.js";
import { readGitHubPublicationToolSelection } from "../github-tool-identity-config.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../harness/tool-surface-bridge.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { resolveBuiltInModelProfile } from "../model-profiles/built-in.js";
import { projectAgentToolDefinition } from "../prepared-tool-definition.js";
import { canonicalizeSessionEntry } from "../sessions/session-manager-persistence-entry.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { SessionManager } from "../sessions/session-manager.js";
import * as promptPool from "../sessions/system-prompt-pool.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import type { ToolSearchCatalogRef } from "../tool-search-types.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createComputerTool } from "../tools/computer-tool.js";
import { listMessageToolBriefly } from "../tools/message-tool-listing.js";
import { buildMessageToolSchemaFromActions } from "../tools/message-tool-schema.js";
import { log } from "./logger.js";
import { prepareMemoryFlushPrefix } from "./run/memory-flush-prefix.js";
import { selectSessionToolPolicyDigest } from "./run/participation-tool-series.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import {
  clearEmbeddedSessionPromptStates,
  buildSystemPromptRouteKey,
  hasSessionToolPin,
  parseSystemPromptRouteKey,
  beginSessionSystemPrompt,
  prepareAnsweredSystemPrompt,
  prepareEmbeddedSessionActiveProjectKeys,
  prepareSessionSystemPrompt,
  prepareSessionPublicationToolListing,
  prepareSessionToolSurface,
  persistSessionSystemPrompt,
  retainEmbeddedSessionPromptState,
  readSessionSentTools,
  readSessionToolReservations,
  retireSessionSystemPrompt,
} from "./session-prompt-state.js";
import {
  readToolSurfaceCheckpoint,
  resolveSessionToolPolicyDigest,
} from "./session-tool-checkpoint.js";

const sessionIds = new Set<string>();
const entryMetadata = { parentId: null, timestamp: "2026-10-01T00:00:00Z" };
const updateHeading =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n";

it.each(["absent", "restored", "empty", "missing-tools", "malformed", "model-change"] as const)(
  "keeps pure checkpoint definitions aligned with host restoration (%s)",
  (shape) => {
    const definition = { name: "read", description: "Read a file", parameters: { type: "object" } };
    const marker = (id: string, data: unknown): SessionEntry => ({
      ...entryMetadata,
      type: "custom",
      id,
      customType: "openclaw.system-prompt",
      data,
    });
    const entries: SessionEntry[] =
      shape === "absent" ? [] : [marker("old-pin", { tools: [definition] })];
    if (shape === "empty") {
      entries.push(marker("empty-pin", { tools: [] }));
    }
    if (shape === "missing-tools") {
      entries.push(marker("retired-pin", { restart: true }));
    }
    if (shape === "malformed") {
      entries.push(marker("bad-pin", { tools: "not an array" }));
    }
    if (shape === "model-change") {
      entries.push({
        ...entryMetadata,
        type: "model_change",
        id: "changed",
        provider: "fixture",
        modelId: "replacement",
      });
    }
    const expected = shape === "restored" ? [definition] : shape === "empty" ? [] : undefined;
    const definitions = readToolSurfaceCheckpoint(entries)?.tools;
    expect(definitions).toEqual(expected);
    const host = readSessionSentTools(entries)?.map(projectAgentToolDefinition);
    const worker = definitions?.map((tool) =>
      projectAgentToolDefinition({ ...tool, label: tool.name }),
    );
    expect(worker).toEqual(host);
  },
);

it.each([
  ["provider", { provider: "other" }],
  ["model", { model: "other" }],
  ["API", { api: "other" }],
  ["endpoint", { baseUrl: "https://other.example" }],
  ["missing endpoint", { baseUrl: undefined }],
  ["invalid route", undefined],
] as const)("ignores stale tools without a model marker (%s)", (_, change) => {
  const entries: SessionEntry[] = [];
  const route = {
    provider: "fixture",
    model: "selected",
    api: "test",
    baseUrl: "https://one.example",
  };
  const active = { provider: route.provider, modelId: route.model, model: route };
  const append = checkpointWriter(entries);
  append("openclaw.system-prompt", { routeKey: buildSystemPromptRouteKey(route), tools: [] });
  expect(readSessionSentTools(entries, active)).toEqual([]);
  const routeKey = change ? buildSystemPromptRouteKey({ ...route, ...change }) : "invalid";
  append("openclaw.system-prompt", { routeKey, tools: [] });
  expect(readSessionSentTools(entries, active)).toBeUndefined();
});

it("restores sent tools only on the original wire model", () => {
  const entries: SessionEntry[] = [];
  const route = {
    provider: "fixture",
    model: "alias",
    api: "test",
    baseUrl: "https://fixture.example",
  };
  const active = (id: string) => ({
    provider: route.provider,
    modelId: route.model,
    model: { ...route, id },
  });
  const key = (wireModel: string) => buildSystemPromptRouteKey({ ...route, wireModel });
  const definition = { name: "read", description: "Read a file", parameters: { type: "object" } };
  const append = checkpointWriter(entries);
  append("openclaw.system-prompt", { routeKey: key("wire-a"), tools: [definition] });
  expect(readSessionSentTools(entries, active("wire-a"))?.map(projectAgentToolDefinition)).toEqual([
    { ...definition, label: "read", executionMode: undefined },
  ]);
  expect(readSessionSentTools(entries, active("wire-b"))).toBeUndefined();
  expect(readSessionSentTools(entries, active("alias"))).toBeUndefined();
  expect(key("alias")).toBe(
    JSON.stringify([
      route.provider,
      route.model,
      route.api,
      route.baseUrl,
      false,
      null,
      null,
      null,
    ]),
  );
  append("openclaw.system-prompt", {
    routeKey: buildSystemPromptRouteKey(route),
    tools: [definition],
  });
  expect(readSessionSentTools(entries, active("alias"))).toHaveLength(1);
  expect(readSessionSentTools(entries, active("wire-a"))).toBeUndefined();
});

it.each([
  { after: "its model's answer", replies: ["saved stop"], kept: true },
  { after: "both models' answers", replies: ["other stop", "saved stop"], kept: true },
  {
    after: "refused and stopped tries",
    replies: ["saved toolUse", "other error", "other aborted"],
    kept: true,
  },
  { after: "an answer that was stopped", replies: ["saved stop", "saved aborted"], kept: true },
  { after: "a third model's answer", replies: ["saved stop", "third stop"], kept: true },
  { after: "a notice from OpenClaw", replies: ["saved stop", "openclaw stop"], kept: true },
  { after: "its model's failure", replies: ["saved stop", "saved error"], kept: false },
  { after: "the other model's answer", replies: ["saved stop", "other toolUse"], kept: false },
  { after: "no answer", replies: [], kept: false },
  {
    after: "its model's answer, until a half answer with a size",
    replies: ["saved stop"],
    kept: true,
    answer: "error text size",
  },
])(
  "keeps the saved prompt when another model is asked after $after: $kept",
  async ({ replies, kept, answer = "toolUse" }) => {
    using lease = retainEmbeddedSessionPromptState("another-model");
    const { state } = lease;
    const entries: SessionEntry[] = [];
    const write = checkpointWriter(entries);
    const route = (provider: string, model: string, wireModel: string, api = "test") =>
      buildSystemPromptRouteKey({
        provider,
        model,
        wireModel,
        api,
        baseUrl: "https://one.example",
      });
    const [saved, other] = [route("saved", "chat", "upstream"), route("other", "alias", "chat")];
    write("openclaw.system-prompt", {
      prefix: "Base.",
      hash: sha256Hex("Base."),
      renderedPrefix: "Base.",
      routeKey: saved,
      historyId: null,
      restart: true,
    });
    const record = async (reply: string) => {
      const [provider, stopReason] = reply.split(" ") as [string, AssistantMessage["stopReason"]];
      const message = makeAssistantMessageFixture({ provider, model: "chat", stopReason });
      if (stopReason === "error") {
        message.content = reply.includes("text") ? [{ type: "text", text: "Half an" }] : [];
      }
      const size = { size: 9, zero: 0 }[reply.split(" ").at(-1)!];
      if (size !== undefined) {
        message.usage.contextUsage = { state: "available", promptTokens: size, totalTokens: size };
      }
      const before = await prepareAnsweredSystemPrompt(state, () => ({ entries }), message);
      before?.leading.forEach(({ customType, data }) => write(customType, data));
      entries.push({ ...entryMetadata, type: "message", id: `reply-${entries.length}`, message });
      before?.commit();
    };
    for (const reply of replies) {
      await record(reply);
    }
    const prepareOn = (routeKey: string, systemPrompt = "Next.") =>
      prepareSessionSystemPrompt({ state, routeKey, entries, systemPrompt });
    expect(prepareOn(route("saved", "chat", "upstream", "another"))).toMatchObject({
      seriesStatus: "restarted:route:api",
      provisional: false,
    });
    const ask = async () => {
      const count = entries.length;
      const prepared = prepareOn(other);
      prepared.commit();
      await persistSessionSystemPrompt(state, write);
      return { ...prepared, rows: entries.slice(count) };
    };
    const row = { data: { routeKey: other, prefix: "Next." } };
    expect(await ask()).toMatchObject({
      restart: true,
      provisional: kept,
      rows: kept ? [] : [row],
    });
    for (const refusal of ["error", "error text", "error size", "error text zero"]) {
      await record(`other ${refusal}`);
      expect(await ask()).toMatchObject({ restart: kept, provisional: kept, rows: [] });
    }
    await record("third stop");
    expect(await ask()).toMatchObject({ restart: kept, provisional: kept, rows: [] });
    expect(prepareOn(saved, "Base.")).toMatchObject({ restart: !kept });
    const count = entries.length;
    await record(`other ${answer}`);
    await record(`other ${answer}`);
    expect(entries.slice(count, -2)).toMatchObject(
      kept ? [{ data: { routeKey: other, restart: true } }, row] : [],
    );
    expect(await ask()).toMatchObject({ restart: false, rows: [] });
    expect(prepareOn(saved).provisional).toBe(answer === "toolUse");
  },
);

function historyEntry(type: "compaction" | "reset", id: string = type): SessionEntry {
  return type === "reset"
    ? { ...entryMetadata, type, id, reason: "reset" }
    : {
        ...entryMetadata,
        type,
        id,
        summary: "Summary.",
        firstKeptEntryId: "user",
        tokensBefore: 100,
      };
}

function promptFixture(id: string, routeKey: string) {
  let lease: ReturnType<typeof retainEmbeddedSessionPromptState>;
  function reload() {
    clearEmbeddedSessionPromptStates([id]);
    lease?.[Symbol.dispose]();
    lease = retainEmbeddedSessionPromptState(id);
    sessionIds.add(id);
  }
  beforeEach(() => reload());
  afterEach(() => lease[Symbol.dispose]());
  return {
    get state() {
      return lease.state;
    },
    reload,
    prepare(systemPrompt: string, entries: SessionEntry[] = [], route = routeKey) {
      return prepareSessionSystemPrompt({
        state: lease.state,
        routeKey: route,
        systemPrompt,
        entries,
      });
    },
    persist(this: void, entries: SessionEntry[]) {
      return persistSessionSystemPrompt(lease.state, checkpointWriter(entries));
    },
  };
}

function appendUpdate(
  entries: SessionEntry[],
  update: NonNullable<ReturnType<typeof prepareSessionSystemPrompt>["update"]>,
  id: string,
) {
  const { customType, content, details } = update;
  entries.push({
    type: "custom_message",
    id,
    timestamp: "2026-10-01T00:00:01Z",
    parentId: entries[0]!.id,
    customType,
    content,
    details,
    display: false,
  });
}

function checkpointWriter(entries: SessionEntry[]) {
  return (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data: structuredClone(data),
      id: `marker-${entries.length}`,
      ...entryMetadata,
    });
  };
}

function prepare(sessionId: string, projectKey: string | null): readonly string[] {
  sessionIds.add(sessionId);
  return prepareEmbeddedSessionActiveProjectKeys(sessionId, projectKey);
}

afterEach(() => {
  clearEmbeddedSessionPromptStates(sessionIds);
  sessionIds.clear();
});

it("unloads prompt payloads after the last attempt while retaining recent projects", () => {
  const sessionId = "idle-prompt-state";
  prepare(sessionId, "project-one");
  const first = retainEmbeddedSessionPromptState(sessionId);
  const overlapping = retainEmbeddedSessionPromptState(sessionId);
  first.state.toolResults.frozen.add("sent-result");
  first[Symbol.dispose]();
  first[Symbol.dispose]();
  {
    using active = retainEmbeddedSessionPromptState(sessionId);
    expect(active.state).toBe(overlapping.state);
  }
  expect(overlapping.state.toolResults.frozen.has("sent-result")).toBe(true);
  overlapping[Symbol.dispose]();
  using reloaded = retainEmbeddedSessionPromptState(sessionId);
  expect(reloaded.state).not.toBe(first.state);
  expect(prepare(sessionId, null)).toEqual(["project-one"]);

  const retired = retainEmbeddedSessionPromptState(sessionId);
  clearEmbeddedSessionPromptStates([sessionId]);
  const replacement = retainEmbeddedSessionPromptState(sessionId);
  retired[Symbol.dispose]();
  using activeReplacement = retainEmbeddedSessionPromptState(sessionId);
  expect(activeReplacement.state).toBe(replacement.state);
  expect(prepare(sessionId, null)).toEqual([]);
  replacement[Symbol.dispose]();
});

it("keeps active attempts canonical beyond the session cache limit", () => {
  const leases = Array.from({ length: 70 }, (_, index) => {
    const id = `concurrent-prompt-${index}`;
    sessionIds.add(id);
    return { id, lease: retainEmbeddedSessionPromptState(id) };
  });
  try {
    for (const { id, lease } of leases) {
      using active = retainEmbeddedSessionPromptState(id);
      expect(active.state).toBe(lease.state);
    }
  } finally {
    for (const { lease } of leases) {
      lease[Symbol.dispose]();
    }
  }
  for (const { id, lease } of leases) {
    using reloaded = retainEmbeddedSessionPromptState(id);
    expect(reloaded.state).not.toBe(lease.state);
  }
});

describe("system prompt series", () => {
  const routeKey = "anthropic/claude-opus-5/anthropic-messages";
  const fixture = promptFixture("system-series", routeKey);
  const persist = fixture.persist;
  const base =
    "Opening instructions.\n## Stable\nKeep this.\n## Changed\nOld.\n## Removed\nRetire this.\n";
  const changed =
    "Opening instructions.\n## Stable\nKeep this.\n## Changed\nNew.\n## Added\nAdd this.\n";
  function project(prefix: string, entries: SessionEntry[] = [], route = routeKey) {
    const result = fixture.prepare(prefix.trimEnd(), entries, route);
    result.commit();
    return result;
  }

  it("pins stable bytes and emits only changed, added, and removed sections", () => {
    const first = project(base);
    expect(first.update).toBeUndefined();
    const next = project(changed);
    expect(next.systemPrompt).toBe(first.systemPrompt);
    expect(next.update?.content).toBe(
      `${updateHeading}## Changed\nNew.\n\n\n## Added\nAdd this.\n\n## Removed\n(removed)`,
    );
    expect(project(changed).update).toBeUndefined();
    expect(project(base).update?.content).toContain("## Added\n(removed)");
    const temporal = project(`${base}${SYSTEM_PROMPT_CACHE_BOUNDARY}## Temporal Context\nday-1`);
    expect(temporal.update?.content).toContain("day-1");
    expect(temporal.update?.content).not.toContain("OPENCLAW_CACHE_BOUNDARY");
  });

  it.each([
    {
      name: "distinct headings",
      before:
        "## Lake depot\nDispatch card: LINE-ALDER.\n\n## Hill depot\nDispatch card: LINE-BIRCH.\n\n",
      after:
        "## Hill depot\nDispatch card: LINE-BIRCH.\n\n## Lake depot\nDispatch card: LINE-ALDER.\n\n",
    },
    {
      name: "interleaved duplicate headings",
      before: "## Lake depot\nFirst.\n\n## Hill depot\nSecond.\n\n## Lake depot\nThird.\n\n",
      after: "## Lake depot\nFirst.\n\n## Lake depot\nThird.\n\n## Hill depot\nSecond.\n\n",
    },
  ])("appends reordered $name while retaining the saved prefix", async ({ before, after }) => {
    const opening = "# Runbook\nThe section order is the priority order.\n\n";
    const ending = "## End of queue\nCheck the departure board.";
    const entries: SessionEntry[] = [];
    const first = project(opening + before + ending);
    await persist(entries);
    fixture.reload();

    const current = opening + after + ending;
    const next = project(current, entries);
    expect(next.systemPrompt).toBe(first.systemPrompt);
    expect(next.restart).toBe(false);
    expect(next.update?.content).toContain(current);
    appendUpdate(entries, next.update!, "reordered");
    await persist(entries);
    fixture.reload();
    const unchanged = project(current, entries);
    expect(unchanged.systemPrompt).toBe(first.systemPrompt);
    expect(unchanged.update).toBeUndefined();
  });

  it.each([false, true])(
    "restores a saved route without its obsolete runtime policy (%s)",
    async (legacyPolicy) => {
      const route = {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        personalProfile: "person-a",
        harness: "openclaw",
        surface: "direct",
      };
      const storedRoute = JSON.stringify([
        route.provider,
        route.model,
        route.api,
        route.baseUrl,
        legacyPolicy,
        route.personalProfile,
        route.harness,
        route.surface,
      ]);
      const entries: SessionEntry[] = [];
      const first = project(base, [], storedRoute);
      await persist(entries);
      fixture.reload();

      const currentRoute = buildSystemPromptRouteKey(route);
      expect(parseSystemPromptRouteKey(storedRoute)).toMatchObject(route);
      expect(parseSystemPromptRouteKey(currentRoute)).toMatchObject(route);
      const next = project(changed, entries, currentRoute);
      expect(next).toMatchObject({
        restart: false,
        seriesStatus: "pinned",
        systemPrompt: first.systemPrompt,
      });
      expect(next.update?.content).toContain("## Changed\nNew.");
    },
  );

  it("preserves large prompt revisions, including distinct lone surrogates", () => {
    const stable = "## Stable\n" + "Keep these instructions.\n".repeat(100);
    const first = `${stable}## Changed\n\ud800`;
    const second = `${stable}## Changed\n\ud801`;
    expect(project(first).systemPrompt).toBe(first);
    const updated = project(second);
    expect(updated.systemPrompt).toBe(first);
    expect(updated.update?.content).toBe(`${updateHeading}## Changed\n\ud801`);
    const pool = vi.spyOn(promptPool, "shareSystemPromptPrefix");
    expect(project(second).update).toBeUndefined();
    expect(pool).not.toHaveBeenCalled();
    pool.mockRestore();
    expect(project(second, [], "other-route").systemPrompt).toBe(second);
  });

  it.each(["compaction", "reset"] as const)(
    "restarts on a new %s, but not when its payload enters or leaves a bounded window",
    (kind) => {
      const state = fixture.state;
      const projectBoundary = (entries: SessionEntry[], historyBoundaryCount: number) => {
        const result = prepareSessionSystemPrompt({
          state,
          routeKey,
          entries,
          historyBoundaryCount,
          systemPrompt: entries.length ? changed : base,
        });
        result.commit();
        return result;
      };
      const first = projectBoundary([], 1);
      expect(projectBoundary([historyEntry(kind, "old")], 1).systemPrompt).toBe(first.systemPrompt);
      const compacted = projectBoundary([historyEntry(kind, "new")], 2);
      expect(compacted.restart).toBe(true);
      expect(compacted.systemPrompt).toBe(changed);
      expect(projectBoundary([], 2).systemPrompt).toBe(compacted.systemPrompt);
      beginSessionSystemPrompt(state);
      expect(projectBoundary([historyEntry(kind, "different-branch")], 2).restart).toBe(true);
    },
  );

  it("re-sends current changes only when the sent history no longer holds them", () => {
    project(base);
    const edit = project(changed);
    const sent = edit.update!;
    expect(edit.updateFor([])).toBe(sent);
    const later = project(
      "Opening instructions.\n## Stable\nKeep this.\n## Changed\nNewer.\n## Added\nAdd this.\n",
    );
    const laterSent = later.update!;
    const quiet = project(
      "Opening instructions.\n## Stable\nKeep this.\n## Changed\nNewer.\n## Added\nAdd this.\n",
    );
    expect(quiet.update).toBeUndefined();
    expect(quiet.updateFor([sent, laterSent])).toBeUndefined();
    expect(quiet.updateFor([])?.content).toBe(
      `${updateHeading}## Changed\nNewer.\n\n\n## Added\nAdd this.\n\n## Removed\n(removed)`,
    );
    expect(quiet.updateFor([laterSent])?.content).toContain("## Added\nAdd this.");
    const stale = { ...sent, content: `${updateHeading}## Changed\nNewer.\nStale tail.` };
    expect(quiet.updateFor([sent, stale])?.content).toContain("## Changed\nNewer.");
  });

  it("keeps reverted sections when reconciling the model's view", () => {
    project("## A\none.\n## B\nstable.");
    const inserted = project("## A\ntwo.\n## C\nold.\n## B\nstable.").update!;
    expect(inserted.content).toContain("(Placed after ## A.)");
    const reverted = project("## A\none.\n## C\nnew.\n## B\nstable.");
    expect(reverted.updateFor([inserted])).toBe(reverted.update);
    expect(reverted.update?.content).toContain("## A\none.");
    const quiet = project("## A\none.\n## C\nnew.\n## B\nstable.");
    expect(quiet.updateFor([inserted, reverted.update!])).toBeUndefined();
    const recovered = quiet.updateFor([inserted])?.content;
    expect(recovered).toContain("## A\none.");
    expect(recovered).toContain("## C\nnew.");
  });

  it("stays quiet after a section returns right after the opening text", () => {
    project("Opening.\n## Style\nWarm.\n## Rules\nR.");
    const removed = project("Opening.\n## Rules\nR.").update!;
    const restored = project("Opening.\n## Style\nWarm.\n## Rules\nR.").update!;
    expect(restored.content).toContain("(Placed after the opening text.)");
    expect(
      project("Opening.\n## Style\nWarm.\n## Rules\nR.").updateFor([removed, restored]),
    ).toBeUndefined();
  });

  it("replaces the whole prompt when a duplicate heading makes placement ambiguous", () => {
    project("## Lake\nA.\n## Hill\nB.");
    expect(project("## Lake\nA.\n## Hill\nB.\n## Lake\nC.").update?.content).toContain(
      "Section order changed.",
    );
  });

  it("places a section inserted before kept sections", () => {
    project("## Lake\nA.\n## Hill\nB.");
    expect(project("## Lake\nA.\n## New\nN.\n## Hill\nB.").update?.content).toBe(
      `${updateHeading}## New\nN.\n(Placed after ## Lake.)`,
    );
    expect(project("## First\nF.\n## Lake\nA.\n## New\nN.\n## Hill\nB.").update?.content).toBe(
      `${updateHeading}## First\nF.\n(Placed first.)`,
    );
    const appended = project("## First\nF.\n## Lake\nA.\n## New\nN.\n## Hill\nB.\n## Tail\nT.");
    expect(appended.update?.content).toContain("## Tail\nT.");
    expect(appended.update?.content).not.toContain("(Placed");
  });

  it("replaces duplicate-heading groups without ambiguous partial removals", () => {
    project("First.\n## File\nOne.\n## Rules\nKeep this.\n## File\nTwo.");
    const current = "Second.\n## File\nChanged.\n## Rules\nKeep this.\n## File\nTwo.";
    const next = project(current);
    expect(next.update?.content).toContain("Second.\n");
    expect(next.update?.content).toContain("## File\nChanged.\n## File\nTwo.");
    expect(project(current).updateFor([next.update!])).toBeUndefined();
    const partial = project("Second.\n## File\nTwo.");
    expect(partial.update?.content).toContain("Section order changed.");
    expect(project("Second.\n## File\nTwo.").update).toBeUndefined();
    expect(project("Second.").update?.content.match(/## File\n\(removed\)/g)).toEqual([
      "## File\n(removed)",
    ]);
  });

  it("delivers permission guidance changes as section updates without repeating them", async () => {
    const entries: SessionEntry[] = [];
    const systemPrompt = `${base}\n<!-- openclaw:attempt:PERMISSION -->\nexample\n<!-- /openclaw:attempt:PERMISSION -->`;
    const notice = (mode: string) =>
      `## Workspace permissions\nThe current workspace permission mode is ${mode}.`;
    const projectNotice = (permissionNotice?: string) => {
      const result = prepareSessionSystemPrompt({
        state: fixture.state,
        routeKey,
        entries,
        systemPrompt,
        permissionNotice,
      });
      result.commit();
      return result;
    };
    const first = projectNotice(notice("workspace"));
    expect(first.systemPrompt).toBe(`${systemPrompt}\n\n${notice("workspace")}`);
    expect(first.update).toBeUndefined();
    await persist(entries);
    for (const mode of ["guarded", "workspace"]) {
      fixture.reload();
      const prepared = projectNotice(notice(mode));
      expect(prepared).toMatchObject({ restart: false, systemPrompt: first.systemPrompt });
      expect(prepared.update?.content).toBe(`${updateHeading}${notice(mode)}`);
      const checkpoints = entries.length;
      await persist(entries);
      expect(entries).toHaveLength(checkpoints + 1);
      fixture.reload();
      expect(projectNotice(notice(mode)).update).toBeUndefined();
      expect(projectNotice().update).toBeUndefined();
      await persist(entries);
      expect(entries).toHaveLength(checkpoints + 1);
    }
  });

  it("retries an unpersisted update after cancellation or a failed checkpoint write", async () => {
    const entries: SessionEntry[] = [];
    project(base);
    await persist(entries);
    const state = fixture.state;
    const first = project(changed, entries);
    beginSessionSystemPrompt(state);
    const retry = project(changed, entries);
    expect(retry.update?.content).toBe(first.update?.content);
    await expect(
      persistSessionSystemPrompt(state, () => {
        throw new Error("write rejected");
      }),
    ).rejects.toThrow("write rejected");
    const sameAttempt = project(changed, entries);
    expect(sameAttempt.restart).toBe(false);
    expect(sameAttempt.update).toBeUndefined();
    await persist(entries);
    expect(project(changed, entries).update).toBeUndefined();
  });

  it("keeps the pinned prompt on reopen after re-sending the checkpointed changes", async () => {
    const entries: SessionEntry[] = [];
    project(base);
    await persist(entries);
    appendUpdate(entries, project(changed, entries).update!, "edit");
    await persist(entries);
    appendUpdate(entries, project(changed, entries).updateFor([])!, "resent");
    fixture.reload();
    const reopened = project(changed, entries);
    expect(reopened.restart).toBe(false);
    expect(reopened.systemPrompt).toBe(base.trimEnd());
    const stray = { ...reopened.updateFor([])!, content: `${updateHeading}## Stray\nX.` };
    appendUpdate(entries, stray, "stray");
    fixture.reload();
    expect(project(changed, entries).restart).toBe(true);
  });

  it("keeps an edited fenced example inside its enclosing section", () => {
    const file = (sample: string) =>
      `## /workspace/AGENTS.md\nShare the daily report.\nExample of a rule file, not a rule:\n\`\`\`md\n## Rules\n${sample}\n\`\`\`\n## Tools\nread`;
    project(file("Withhold the report."));
    const edited = project(file("Withhold every report."));
    const content = edited.update!.content;
    expect(content).toContain(
      "Example of a rule file, not a rule:\n```md\n## Rules\nWithhold every report.\n```",
    );
    expect(content.split("\n## Rules")[0]).toContain("```md");
    expect(content).not.toContain("## Tools");
    expect(project(file("Withhold every report.")).updateFor([edited.update!])).toBeUndefined();
  });

  it("sends dropped earlier edits with a new edit and stays quiet after a reorder", () => {
    project("## A\nA1.\n## B\nB1.");
    const first = project("## A\nA2.\n## B\nB1.");
    const second = project("## A\nA2.\n## B\nB2.");
    expect(second.updateFor([first.update!])).toBe(second.update);
    const recovered = second.updateFor([])!.content;
    expect(recovered).toContain("## A\nA2.");
    expect(recovered).toContain("## B\nB2.");

    const reordered = project("## B\nB2.\n## A\nA2.");
    expect(reordered.update?.content).toContain("Section order changed.");
    const edited = project("## B\nB3.\n## A\nA2.");
    const quiet = project("## B\nB3.\n## A\nA2.");
    const sent = [first.update!, second.update!, reordered.update!, edited.update!];
    expect(quiet.updateFor(sent)).toBeUndefined();
    expect(quiet.updateFor(sent.slice(0, 3))?.content).toContain("## B\nB3.");
  });

  it("rebuilds after a worker update that no checkpoint accounts for", async () => {
    const entries: SessionEntry[] = [];
    project(base);
    await persist(entries);
    const update = project(changed, entries).update!;
    entries.push({
      type: "custom_message",
      id: "worker-carrier",
      timestamp: "2026-10-01T00:00:01Z",
      parentId: entries[0]!.id,
      customType: "openclaw.runtime-context",
      content: `Facts\n\n${update.content}`,
      details: {
        source: "openclaw-runtime-context",
        runtimeContextCarrier: true,
        fragments: [
          { kind: "conversation-data", text: "Facts" },
          { kind: "runtime-instruction", text: update.content },
        ],
      },
      display: false,
    });
    fixture.reload();
    expect(project(base, entries).restart).toBe(true);
  });

  it("reconciles a durable checkpoint after its acknowledgment fails", async () => {
    const entries: SessionEntry[] = [];
    project(base);
    await persist(entries);
    const update = project(changed, entries).update!;
    appendUpdate(entries, update, "durable-update");
    const state = fixture.state;
    await expect(
      persistSessionSystemPrompt(state, (customType, data) => {
        checkpointWriter(entries)(customType, data);
        Object.assign(entries.at(-1)!, {
          id: "durable-checkpoint",
          parentId: "durable-update",
          timestamp: "2026-10-01T00:00:02Z",
        });
        throw new Error("checkpoint acknowledgment rejected");
      }),
    ).rejects.toThrow("checkpoint acknowledgment rejected");
    expect(entries.at(-1)).toMatchObject({ data: { renderedPrefix: changed.trimEnd() } });

    beginSessionSystemPrompt(state);
    const restored = project(base, entries);
    expect(restored.restart).toBe(false);
    expect(restored.systemPrompt).toBe(base.trimEnd());
    expect(restored.update?.content).toContain("## Changed\nOld.");
    await persist(entries);
    expect(entries.at(-1)).toMatchObject({
      data: { restart: false, renderedPrefix: base.trimEnd() },
    });
  });

  it.each([false, true])(
    "re-pins an override persisted without its checkpoint (processRestart=%s)",
    async (processRestart) => {
      const entries: SessionEntry[] = [];
      project(base);
      await persist(entries);
      const update = project(changed, entries).update!;
      appendUpdate(entries, update, "orphan-update");
      expect(project(changed, entries).restart).toBe(false);
      if (processRestart) {
        fixture.reload();
      }
      const state = fixture.state;
      beginSessionSystemPrompt(state);
      const recovered = project(base, entries);
      expect(recovered.restart).toBe(true);
      expect(recovered.update).toBeUndefined();
      await persist(entries);
      expect(entries.at(-1)).toMatchObject({
        type: "custom",
        data: { restart: true, renderedPrefix: base.trimEnd() },
      });
      expect(project(base, entries).restart).toBe(false);
    },
  );

  it("publishes a restart marker once when preparation and admission accept the same projection", async () => {
    const entries: SessionEntry[] = [];
    const prepared = project(base);
    await persist(entries);
    prepared.commit();
    await persist(entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ data: { restart: true } });
    expect(fixture.state.pendingSystemPrompt).toBeUndefined();
  });

  it.each(["first request", "route", "compaction", "reset"] as const)(
    "preserves current permission guidance when a series starts after %s",
    (reason) => {
      if (reason !== "first request") {
        project(base);
      }
      const notice =
        "## Workspace permissions\nThe current workspace permission mode is read-only.";
      const input = {
        state: fixture.state,
        routeKey: reason === "route" ? "other route" : routeKey,
        systemPrompt: `${changed}${SYSTEM_PROMPT_CACHE_BOUNDARY}dynamic`,
        permissionNotice: notice,
        entries: reason === "compaction" || reason === "reset" ? [historyEntry(reason)] : [],
      };
      const prepared = prepareSessionSystemPrompt(input);
      expect(prepared).toMatchObject({
        restart: true,
        systemPrompt: `${changed}${SYSTEM_PROMPT_CACHE_BOUNDARY}dynamic\n\n${notice}`,
      });
      expect(prepared.update).toBeUndefined();
      prepared.commit();
      expect(prepareSessionSystemPrompt(input)).toMatchObject({
        restart: false,
        update: undefined,
      });
    },
  );

  it("restores the pinned series and delivers intervening changes", async () => {
    const entries: SessionEntry[] = [];
    const first = project(base);
    await persist(entries);
    project(changed, entries);
    await persist(entries);
    await persist(entries);
    expect(entries).toHaveLength(2);
    fixture.reload();
    const resumed = project(changed, entries);
    expect(resumed.restart).toBe(false);
    expect(resumed.update).toBeUndefined();
    expect(resumed.systemPrompt).toBe(first.systemPrompt);
    await persist(entries);
    expect(entries).toHaveLength(2);
    expect(project(base, entries).update?.content).toContain("## Changed\nOld.");
  });
});

describe("prompt history identity across bounded windows", () => {
  const routeKey = "openai/gpt-6-sol/openai-responses";
  const fixture = promptFixture("history-identity", routeKey);
  const prepareCounted = (
    systemPrompt: string,
    entries: SessionEntry[],
    historyBoundaryCount?: number,
  ) => {
    const result = prepareSessionSystemPrompt({
      state: fixture.state,
      routeKey,
      systemPrompt,
      entries,
      historyBoundaryCount,
    });
    result.commit();
    return result;
  };
  const refreshed = "Base.\n## AGENTS.md\nNew rule.";

  it("restarts when the window's checkpoint predates a compaction outside it", async () => {
    const entries: SessionEntry[] = [];
    prepareCounted("Base.", entries, 0);
    await fixture.persist(entries);
    fixture.reload();
    const next = prepareCounted(refreshed, entries, 1);
    expect(next).toMatchObject({
      restart: true,
      seriesStatus: "restarted:history",
      systemPrompt: refreshed,
    });
    expect(next.update).toBeUndefined();
  });

  it.each([0, undefined])(
    "keeps a never-compacted session pinned (checkpoint boundary count %s)",
    async (writtenCount) => {
      const entries: SessionEntry[] = [];
      prepareCounted("Base.", entries, writtenCount);
      await fixture.persist(entries);
      fixture.reload();
      const next = prepareCounted(refreshed, entries, 0);
      expect(next).toMatchObject({ restart: false, seriesStatus: "pinned", systemPrompt: "Base." });
      expect(next.update?.content).toContain("New rule.");
    },
  );
});

describe("session tool surface", () => {
  const routeKey = "openai/gpt-6-sol/openai-responses";
  const fixture = promptFixture("tool-surface", routeKey);
  const names = (tools: { name: string }[]) => tools.map(({ name }) => name).toSorted();
  const tool = (
    name: string,
    description = `${name} tool`,
    parameters: unknown = { type: "object", properties: { [name]: { type: "string" } } },
  ) =>
    ({
      name,
      label: name,
      description,
      parameters,
      execute: async () => ({
        content: [{ type: "text" as const, text: `${name} ran` }],
        details: {},
      }),
    }) as unknown as AnyAgentTool;
  const surface = (
    tools: AnyAgentTool[],
    entries: SessionEntry[] = [],
    route = routeKey,
    toolPolicy = "policy-a",
  ) => {
    const input = { state: fixture.state, routeKey: route, toolPolicy, entries };
    return prepareSessionToolSurface({
      ...input,
      tools,
      legacyRefusalAliases: readSessionToolReservations(input, tools),
    });
  };
  const definitions = (tools: AnyAgentTool[]) =>
    tools
      .map(({ name, description, parameters }) => ({ name, description, parameters }))
      .toSorted((a, b) => a.name.localeCompare(b.name));
  async function persist(entries: SessionEntry[], prompt = "Base.") {
    fixture.prepare(prompt, entries).commit();
    await fixture.persist(entries);
  }

  it.each([false, true])(
    "pins initial computer capabilities across turns (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const first = createComputerTool({
        pairedNodeComputerUse: { actions: ["screenshot", "list_windows"] },
      });
      const initial = JSON.stringify(definitions(surface([first])));
      expect(initial).toBe(JSON.stringify(definitions([first])));
      await persist(entries);
      if (restored) {
        fixture.reload();
      }
      const current = createComputerTool({
        pairedNodeComputerUse: {
          actions: ["launch_app"],
          gateway: { configured: false, available: false },
        },
      });
      expect(JSON.stringify(definitions([current]))).not.toBe(initial);
      const next = surface([current], entries);
      expect(JSON.stringify(definitions(next))).toBe(initial);
      expect(next[0]!.execute).toBe(current.execute);
      const unavailable = surface([], entries);
      expect(JSON.stringify(definitions(unavailable))).toBe(initial);
      expect((await unavailable[0]!.execute("unavailable", {})).details).toMatchObject({
        gated: true,
      });
      expect(definitions(surface([current], entries, routeKey, "new-provider-config"))).toEqual(
        definitions([current]),
      );
    },
  );

  it("keeps a saved full definition when the tool later lists a shorter one", async () => {
    const entries: SessionEntry[] = [];
    const full = tool("message", "Send messages.");
    const listed = tool("message", "Send messages. More fields: silent.", {
      type: "object",
      properties: {},
    });
    const saved = definitions(surface([full]));
    await persist(entries);
    fixture.reload();
    const next = surface([listed], entries);
    expect(definitions(next)).toEqual(saved);
    expect(next[0]!.execute).toBe(listed.execute);
    fixture.reload();
    expect(definitions(surface([listed]))).toEqual(definitions([listed]));
  });

  it.each(["mobile_ui", "fixture_transfer"])(
    "settles %s route loss and return without changing other pinned tools",
    async (nodeToolName) => {
      const entries: SessionEntry[] = [];
      const nodes = tool("nodes", "Discover nodes.");
      const nodeTool = tool(nodeToolName, "Use a compatible paired device.");
      if (nodeToolName !== "mobile_ui") {
        setPluginToolMeta(nodeTool, {
          pluginId: "fixture",
          optional: false,
          nodeToolOffer: { commands: ["fixture.fetch"] },
        });
      }
      expect(surface([nodes], entries).map(({ name }) => name)).toEqual(["nodes"]);
      await persist(entries);
      fixture.reload();

      const next = surface([tool("nodes", "Changed discovery."), nodeTool], entries);
      expect(next.map(({ name, description }) => ({ name, description }))).toEqual([
        { name: nodes.name, description: nodes.description },
        { name: nodeTool.name, description: nodeTool.description },
      ]);
      await persist(entries);
      fixture.reload();

      const afterRemoval = prepareSessionToolSurface({
        state: fixture.state,
        routeKey,
        toolPolicy: "policy-a",
        entries,
        tools: [nodes],
        ...(nodeToolName === "mobile_ui"
          ? { mobileUiUnavailable: true }
          : { absentPluginNodeOffers: new Map([[nodeToolName, true]]) }),
      });
      expect(afterRemoval.map(({ name }) => name)).toEqual(["nodes"]);
      await persist(entries);
      fixture.reload();
      expect(readSessionSentTools(entries)?.map(({ name }) => name)).toEqual(["nodes"]);
      expect(surface([nodes, nodeTool], entries).map(({ name }) => name)).toEqual([
        "nodes",
        nodeToolName,
      ]);
    },
  );

  it("checks a guest's message call against the full schema behind a saved short one", async () => {
    const entries: SessionEntry[] = [];
    const schema = buildMessageToolSchemaFromActions(["send"], {
      includePresentation: true,
      includeDeliveryPin: false,
      includeBestEffort: false,
    });
    const tools = [tool("message", "Send messages.", schema), tool("tool_describe")];
    const catalog = {
      current: { entries: [{ source: "openclaw", name: "message" }] },
    } as unknown as ToolSearchCatalogRef;
    const owner = listMessageToolBriefly(tools, catalog);
    expect(owner[0]!.parameters).not.toBe(schema);
    surface(owner);
    await persist(entries);
    fixture.reload();
    const guest = listMessageToolBriefly(tools, catalog, {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:guest",
      tools: ["message"],
    });
    const pinned = surface(guest, entries).find(({ name }) => name === "message")!;
    expect(pinned.parameters).toEqual(owner[0]!.parameters);
    expect(
      prepareResolvedToolCall(pinned as never, {
        type: "toolCall",
        id: "call",
        name: "message",
        arguments: { action: "send", message: "Hi", dryRun: 1 },
      }),
    ).toMatchObject({ kind: "prepared", args: { dryRun: true } });
  });

  it.each(["warm", "restored", "legacy"] as const)(
    "keeps the publication definition and pinned tools through discovery refresh (%s)",
    async (mode) => {
      const entries: SessionEntry[] = [];
      const first = tool("github_publish", "Original publication actions");
      bindAgentToolListingScope(first, "original-capabilities");
      const listing = (current: AnyAgentTool, refresh = false) =>
        prepareSessionPublicationToolListing({
          state: fixture.state,
          routeKey,
          toolPolicy: "policy-a",
          entries,
          tools: [current],
          refresh,
        });
      const initial = definitions(surface(mode === "legacy" ? [first] : listing(first), entries));
      await persist(entries);
      if (mode !== "warm") {
        fixture.reload();
        surface([first], entries);
      }
      const series = fixture.state.toolSurface!;
      const pinned = series.tools;
      const current = tool("github_publish", "Discovered publication actions", {
        type: "object",
        properties: { discovered: { type: "boolean" } },
      });
      bindAgentToolListingScope(current, "discovered-capabilities");
      const refreshed = listing(current, true);
      expect(definitions(refreshed)).toEqual(initial);
      expect(refreshed[0]!.execute).toBe(current.execute);
      expect((fixture.state.pendingToolSurface ?? fixture.state.toolSurface)?.tools).toBe(pinned);
      expect(series.tools).toBe(pinned);
      expect(definitions(surface(refreshed, entries))).toEqual(initial);
      await persist(entries);
      expect(fixture.state.toolSurface?.tools).toBe(pinned);
      fixture.reload();
      expect(definitions(surface(listing(current, true), entries))).toEqual(initial);
    },
  );

  it.each([false, true])(
    "re-pins changed requester definitions without mutating the prior series (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const alice = tool("whoami", "Alice's account");
      const bob = tool("whoami", "Bob's account");
      const listing = (requesterMcpListingKey: string | undefined, tools: AnyAgentTool[]) =>
        prepareSessionToolSurface({
          state: fixture.state,
          routeKey,
          toolPolicy: "policy-a",
          entries,
          tools,
          requesterMcpListingKey,
        });
      listing("alice", [alice]);
      await persist(entries);
      if (restored) {
        fixture.reload();
      }
      listing(undefined, [alice]);
      const previous = fixture.state.toolSurface!;
      const changed = listing("bob", [bob]);
      expect(definitions(changed)).toEqual(definitions([bob]));
      expect(changed[0]!.execute).toBe(bob.execute);
      expect(fixture.state.pendingToolSurface).not.toBe(previous);
      expect(previous.tools).toEqual([{ ...definitions([alice])[0], mcpIdentity: null }]);
      expect(fixture.prepare("Base.", entries).restart).toBe(false);
      await persist(entries);
      fixture.reload();
      expect(definitions(listing(undefined, [bob]))).toEqual(definitions([bob]));
    },
  );

  it("shares published descriptors across sessions without sharing changed or mutable definitions", () => {
    const parameters = publishRuntimeToolInputSchema({ type: "object", properties: {} }).schema;
    const pin = (name: string, description: string, schema = parameters) => {
      fixture.reload();
      surface([tool(name, description, schema)]);
      return fixture.state.pendingToolSurface!.tools![0]!;
    };
    const first = pin("read", "Read a file 🦞\ud800");
    expect(pin("read", "Read a file 🦞\ud800")).toBe(first);
    const renamed = pin("other", first.description);
    expect(renamed).not.toBe(first);
    expect(renamed.name).toBe("other");
    const changed = pin("read", "New description");
    expect(changed).not.toBe(first);
    expect(first.description).toBe("Read a file 🦞\ud800");
    expect(pin("read", "New description")).toBe(changed);
    const replacement = publishRuntimeToolInputSchema({
      type: "object",
      required: ["path"],
    }).schema;
    expect(pin("read", "New description", replacement).parameters).toBe(replacement);
    const mutable = { type: "object", properties: {} };
    expect(pin("read", "New description", mutable)).not.toBe(
      pin("read", "New description", mutable),
    );
  });

  it("reuses admitted tool payloads when checkpointing a changed prompt", async () => {
    const entries: SessionEntry[] = [];
    const parameters = publishRuntimeToolInputSchema({
      type: "object",
      properties: { path: { type: "string", description: "Path to read 🦞\ud800" } },
    }).schema;
    surface([tool("read", "Read a file", parameters), tool("exec")]);
    const write = (customType: string, data: unknown) => {
      const entry = {
        ...entryMetadata,
        type: "custom" as const,
        id: `checkpoint-${entries.length}`,
        customType,
        data,
      };
      const expected = JSON.stringify(entry);
      const canonical = canonicalizeSessionEntry(entry);
      expect(JSON.stringify(canonical)).toBe(expected);
      const saved = canonical.data as { tools: { name: string; parameters: unknown }[] };
      expect(saved.tools.find((pin) => pin.name === "read")?.parameters).toBe(parameters);
      entries.push(canonical);
    };
    fixture.prepare("Base.", entries).commit();
    await persistSessionSystemPrompt(fixture.state, write);
    const pinned = fixture.state.toolSurface!.tools;
    fixture.prepare("Base.\n## Skills\nRefreshed.", entries).commit();
    const ownKeys = vi.spyOn(Reflect, "ownKeys");
    const descriptors = vi.spyOn(Object, "getOwnPropertyDescriptor");
    try {
      await persistSessionSystemPrompt(fixture.state, write);
      expect(ownKeys.mock.calls.filter(([value]) => value === pinned)).toHaveLength(0);
      expect(descriptors.mock.calls.filter(([value]) => value === pinned)).toHaveLength(0);
    } finally {
      ownKeys.mockRestore();
      descriptors.mockRestore();
    }
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      data: { tools: pinned, renderedPrefix: "Base.\n## Skills\nRefreshed." },
    });
  });

  it.each([
    ["policy-a", "policy-a", "gateway"],
    ["policy-a", "policy-b", "gateway"],
    ["policy-b", "policy-b", "gateway"],
    ["policy-b", "policy-b", "calendar_sync"],
    ["policy-a", "policy-a", "calendar_with_node"],
    ["policy-b", "policy-b", "calendar_with_node"],
  ])(
    "recovers an ordinary tool after an upgrade from %s to %s (%s)",
    async (offlinePolicy, policy, name) => {
      const entries: SessionEntry[] = [];
      const legacy = tool(name, "Legacy description");
      checkpointWriter(entries)("openclaw.system-prompt", {
        prefix: "Base.",
        routeKey,
        historyId: null,
        toolPolicy: "policy-a",
        tools: definitions([legacy]),
      });
      expect(readSessionSentTools(entries)?.[0]?.description).toBe(legacy.description);
      const history = JSON.stringify(entries);
      const node = tool(name);
      bindAgentToolNodeInvocation(node, { nodeId: "paired", command: "calendar.sync" });
      const inventory = name === "calendar_with_node" ? [node] : [];
      const offline = surface(inventory, entries, routeKey, offlinePolicy);
      if (offlinePolicy === "policy-a" || inventory.length) {
        const absent = offline.find((t) => t.name === name)!;
        expect((await absent.execute("absent", {})).details).toMatchObject({ gated: true });
      } else {
        expect(offline).toEqual([]);
      }
      expect(JSON.stringify(entries)).toBe(history);
      await persist(entries);
      fixture.reload();
      const live = tool(name);
      const [restored] = surface([live], entries, routeKey, policy);
      expect(restored!.execute).toBe(live.execute);
      expect(restored!.description).toBe(live.description);
      expect(JSON.stringify((await restored!.execute("upgraded", {})).content)).toContain("ran");
    },
  );

  it("keeps every pinned definition on a turn that builds fewer tools and refuses the missing ones", async () => {
    const entries: SessionEntry[] = [];
    const userTurn = surface([tool("read"), tool("gateway"), tool("message")]);
    await persist(entries);
    const backgroundTurn = surface([tool("read"), tool("message")], entries);
    expect(definitions(backgroundTurn)).toEqual(definitions(userTurn));
    const refused = await backgroundTurn
      .find((entry) => entry.name === "gateway")!
      .execute("x", {});
    expect(refused.details).toMatchObject({ gated: true });
    expect(JSON.stringify(refused.content)).toContain("gateway is not available in this turn");
  });

  it("preserves pins across prompt admission and checkpoints, and holds restored pins", async () => {
    const entries: SessionEntry[] = [];
    surface([tool("read"), tool("gateway")]);
    await retireSessionSystemPrompt(fixture.state, routeKey, () => undefined);
    expect(fixture.state.pendingToolSurface?.tools?.map((entry) => entry.name)).toEqual([
      "gateway",
      "read",
    ]);
    await persist(entries);
    fixture.reload();
    const restored = surface([tool("read")], entries);
    expect(names(restored)).toEqual(["gateway", "read"]);
    expect(fixture.state.pendingToolSurface).toBeUndefined();
    await persist(entries, "Base.\n\n## Skills\nrefreshed");
    fixture.reload();
    expect(names(surface([tool("read")], entries))).toEqual(["gateway", "read"]);
    expect(names(surface([tool("read"), tool("heartbeat_respond")], entries))).toEqual([
      "gateway",
      "read",
    ]);
    expect(fixture.state.pendingToolSurface).toBeUndefined();
  });

  it("holds the series tool set and definitions when a cron turn builds more tools", async () => {
    const entries: SessionEntry[] = [];
    const userTurn = surface([tool("read"), tool("message")]);
    await persist(entries);
    const nodeComputer = createComputerTool({
      pairedNodeComputerUse: { actions: ["screenshot", "list_windows"] },
    });
    const changedRead = tool("read", "read v2", { type: "object", properties: {} });
    const cronTurn = surface([changedRead, tool("message"), nodeComputer], entries);
    expect(definitions(cronTurn)).toEqual(definitions(userTurn));
    expect(fixture.state.pendingToolSurface).toBeUndefined();
    const read = cronTurn.find((entry) => entry.name === "read")!;
    expect(JSON.stringify((await read.execute("x", {})).content)).toContain("read ran");
  });

  it("keeps pinned definitions when a later turn builds more tools", async () => {
    const entries: SessionEntry[] = [];
    surface([tool("read")]);
    await persist(entries);
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const later = (tools: AnyAgentTool[]) =>
      prepareSessionToolSurface({
        state: fixture.state,
        routeKey,
        toolPolicy: "policy-a",
        entries,
        tools,
        sessionId: "filtering-session",
      });
    const changedRead = tool("read", "read v2", { type: "object", properties: {} });
    const replyTurn = later([changedRead, tool("message")]);
    expect(names(replyTurn)).toEqual(["read"]);
    expect(definitions(replyTurn)[0]).toEqual(definitions([tool("read")])[0]);
    later([changedRead, tool("message")]);
    expect(info.mock.calls.map(([line]) => line)).toEqual([
      "[prompt-cache] tool definition differs from the session pin; serving the pinned definition: tool=read fields=description,parameters.properties.read sessionId=filtering-session",
    ]);
    info.mockRestore();
  });

  it.each(["missing", "legacy"])("starts a pin for a %s listing", async (kind) => {
    const entries: SessionEntry[] = [];
    await persist(entries);
    expect(entries[0]).not.toHaveProperty("data.tools");
    if (kind === "legacy") {
      checkpointWriter(entries)("openclaw.system-prompt", {
        routeKey,
        historyId: null,
        toolPolicy: "policy-a",
        tools: definitions([tool("read")]),
      });
    }
    fixture.reload();
    expect(names(surface([tool("read"), tool("message")], entries))).toEqual(["message", "read"]);
    await persist(entries);
    fixture.reload();
    expect(names(surface([tool("read"), tool("message"), tool("computer")], entries))).toEqual([
      "message",
      "read",
    ]);
  });

  it("keeps the series when a bounded window starts after the compaction", async () => {
    const entries: SessionEntry[] = [historyEntry("compaction", "compaction-1")];
    const prepareWindow = (systemPrompt: string, window: SessionEntry[]) =>
      prepareSessionSystemPrompt({
        state: fixture.state,
        routeKey,
        systemPrompt,
        entries: window,
        historyBoundaryCount: 1,
      });
    prepareWindow("Base.", entries).commit();
    await fixture.persist(entries);
    fixture.reload();
    const prepared = prepareWindow("Base.\n## AGENTS.md\nNew rule.", entries.slice(1));
    expect(prepared.restart).toBe(false);
    expect(prepared.systemPrompt).toBe("Base.");
    expect(prepared.update?.content).toContain("New rule.");
  });

  it("retires the pin at compaction instead of carrying it into the new history", async () => {
    const entries: SessionEntry[] = [];
    surface([tool("read"), tool("gateway")]);
    await persist(entries);
    entries.push(historyEntry("compaction", "compaction-1"));
    await persist(entries);
    expect(entries.at(-1)).toMatchObject({ data: { historyId: "compaction-1" } });
    expect(entries.at(-1)).not.toHaveProperty("data.tools");
    fixture.reload();
    expect(surface([tool("read")], entries).map((entry) => entry.name)).toEqual(["read"]);
  });

  it("loads a checkpoint written before the pin and starts a pin from it", async () => {
    const entries: SessionEntry[] = [];
    await persist(entries);
    expect(entries[0]).not.toHaveProperty("data.tools");
    fixture.reload();
    expect(fixture.prepare("Base.", entries).restart).toBe(false);
    expect(surface([tool("read")], entries).map((entry) => entry.name)).toEqual(["read"]);
    expect(fixture.state.pendingToolSurface?.tools?.map((entry) => entry.name)).toEqual(["read"]);
  });

  it("lets a retained Memory import send the final-page receipt after an upgrade", async () => {
    const entries: SessionEntry[] = [];
    const name = "knowledge_memory_import_progress";
    const operation = { type: "string" };
    const legacy = tool(name, undefined, { type: "object", properties: { operation } });
    const legacyPolicy = "55e4cbb3668b7dcac297ca81b3f743d168ac4656c5dae7783f08a993e72f5aeb";
    surface([legacy], entries, routeKey, legacyPolicy);
    await persist(entries);
    fixture.reload();
    const current = tool(name, undefined, {
      type: "object",
      properties: { operation, readReceipt: { type: "string" } },
    });
    const policy = resolveSessionToolPolicyDigest({}, "main", {
      knowledge_scribe: { kind: "memory", sources: ["daily-notes"] },
    });
    expect(surface([current], entries, routeKey, policy)[0]?.parameters).toMatchObject({
      properties: { readReceipt: { type: "string" } },
    });
  });

  it("ties the pin to a history limit only while one is set", () => {
    const policy = (maxActiveTranscriptBytes?: number | string) =>
      resolveSessionToolPolicyDigest(
        { agents: { defaults: { compaction: { maxActiveTranscriptBytes } } } },
        "main",
      );
    const shipped = "7a2d5c3f017b26bc99f12b36c39fb00c8502b1b9ea1b192bfe3123354d8a6c0d";
    expect(resolveSessionToolPolicyDigest({}, "main")).toBe(shipped);
    expect(policy()).toBe(shipped);
    expect(policy(0)).toBe(shipped);
    expect(policy("64kb")).not.toBe(shipped);
    expect(policy("64kb")).toBe(policy(64 * 1024));
    expect(policy("64kb")).not.toBe(policy("128kb"));
  });

  it("starts one new pin after an upgrade changes the tool policy digest", async () => {
    const config = { tools: { toolSearch: { mode: "tools" as const } } };
    const preUpgrade = sha256Hex(
      stableStringify([
        config.tools,
        undefined,
        undefined,
        undefined,
        readGitHubPublicationToolSelection(config),
      ]),
    );
    const postUpgrade = resolveSessionToolPolicyDigest(config, "main");
    expect(postUpgrade).not.toBe(preUpgrade);
    expect(resolveSessionToolPolicyDigest(config, "main")).toBe(postUpgrade);
    const entries: SessionEntry[] = [];
    surface([tool("read")], entries, routeKey, preUpgrade);
    await persist(entries);
    fixture.reload();
    const after = surface([tool("read"), tool("message")], entries, routeKey, postUpgrade);
    expect(after.map((entry) => entry.name)).toEqual(["message", "read"]);
    await persist(entries);
    fixture.reload();
    expect(
      surface([tool("read")], entries, routeKey, postUpgrade).map((entry) => entry.name),
    ).toEqual(["message", "read"]);
  });

  const searchModel = makeProviderModelFixture({
    id: "ordinary-model",
    provider: "fixture",
    api: "openai-responses",
    baseUrl: "https://example.test",
  });
  const searchRoute = buildSystemPromptRouteKey({
    provider: searchModel.provider,
    model: searchModel.id,
    api: searchModel.api,
    baseUrl: searchModel.baseUrl,
    harness: "openclaw",
    surface: "tools",
  });
  function searchAttempt(
    lean: boolean,
    toolSearch?: NonNullable<OpenClawConfig["tools"]>["toolSearch"],
  ) {
    const config: OpenClawConfig = {
      agents: { defaults: { experimental: { localModelLean: lean } } },
      ...(toolSearch === undefined ? {} : { tools: { toolSearch } }),
    };
    return {
      config,
      agentId: "main",
      provider: searchModel.provider,
      modelId: searchModel.id,
      model: searchModel,
    };
  }
  function sizedAttempt(
    parameterCount: number,
    toolSearch?: NonNullable<OpenClawConfig["tools"]>["toolSearch"],
  ) {
    const input = searchAttempt(false, toolSearch);
    const { modelProfile } = prepareCandidateModelProfile({
      ...input,
      runtime: "openclaw",
      selectedModel: { parameterCount },
    });
    return {
      ...input,
      model: { ...input.model, toolSearchMode: "tools" as const },
      runtimePlan: { modelProfile },
    };
  }
  function searchTurn(
    lean: boolean,
    entries: SessionEntry[],
    toolSearch?: NonNullable<OpenClawConfig["tools"]>["toolSearch"],
    parameterCount?: number,
  ) {
    const attempt =
      parameterCount === undefined
        ? searchAttempt(lean, toolSearch)
        : sizedAttempt(parameterCount, toolSearch);
    const runtime = createAgentHarnessToolSurfaceRuntimeCore({
      ...attempt,
      modelProvider: attempt.provider,
      modelToolsEnabled: true,
    });
    onTestFinished(runtime.cleanup);
    expect(runtime.plan.codeModeControlsEnabled).toBe(false);
    expect(runtime.plan.toolSearchControlsEnabled).toBe(true);
    expect(runtime.plan.toolSearchConfig.mode).toBe("tools");
    const built = runtime.compactTools([
      tool("read"),
      tool("write"),
      ...(parameterCount === undefined ? [] : [tool("web_search")]),
    ]).tools;
    const policy = selectSessionToolPolicyDigest(
      attempt,
      "main",
      undefined,
      (candidate) =>
        hasSessionToolPin({
          state: fixture.state,
          entries,
          routeKey: searchRoute,
          toolPolicy: candidate,
        }),
      runtime.plan,
    );
    const pinned = surface(built, entries, searchRoute, policy);
    const current = built.find((item) => item.name === "tool_search")!;
    const search = pinned.find((item) => item.name === "tool_search")!;
    expect(search).toBeDefined();
    expect(search.parameters).toEqual(current.parameters);
    expect(search.execute).toBe(current.execute);
    return {
      policy,
      search,
      visible: names(pinned),
      limit: runtime.plan.toolSearchConfig.searchDefaultLimit,
    };
  }
  async function persistSearchSurface(entries: SessionEntry[]) {
    fixture.prepare("Base.", entries, searchRoute).commit();
    await fixture.persist(entries);
  }
  async function expectSearchBatchLimit(search: AnyAgentTool, limit: number) {
    expect(JSON.stringify(search.parameters)).toContain("an omitted item limit counts as " + limit);
    const queries = Array.from({ length: 7 }, () => ({ query: "read" }));
    const omitted = search.execute("omitted-batch", { queries });
    if (limit === 8) {
      await expect(omitted).rejects.toThrow(
        "batch queries resolve to 56 results, but may request at most 50",
      );
    } else {
      await expect(omitted).resolves.toMatchObject({ details: { results: queries } });
    }
    await expect(
      search.execute("explicit-batch", {
        queries: queries.map(({ query }) => ({ query, limit: 1 })),
      }),
    ).resolves.toMatchObject({ details: { results: queries } });
    await expect(
      search.execute("over-cap-batch", {
        queries: queries.map(({ query }) => ({ query, limit: 8 })),
      }),
    ).rejects.toThrow("may request at most 50");
  }

  it.each([false, true])(
    "refreshes equal-limit pins only when size changes tool placement (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const first = searchTurn(false, entries, undefined, 21_000_000_000);
      expect(first.limit).toBe(5);
      expect(first.visible).toContain("web_search");
      await persistSearchSurface(entries);
      const original = structuredClone(entries[0]);
      if (restored) {
        fixture.reload();
      }
      const small = searchTurn(false, entries, undefined, 20_000_000_000);
      expect(small.limit).toBe(5);
      expect(small.visible).not.toContain("web_search");
      expect(small.policy).not.toBe(first.policy);
      await persistSearchSurface(entries);
      fixture.reload();
      const next = searchTurn(false, entries, undefined, 7_000_000_000);
      expect(next.policy).toBe(small.policy);
      expect(next.visible).toEqual(small.visible);
      await persistSearchSurface(entries);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual(original);

      const controls = { enabled: true, searchDefaultLimit: 5 };
      const explicit = searchTurn(false, entries, controls, 7_000_000_000);
      await persistSearchSurface(entries);
      fixture.reload();
      expect(searchTurn(false, entries, controls, 21_000_000_000).policy).toBe(explicit.policy);
      await persistSearchSurface(entries);
      expect(entries).toHaveLength(3);
    },
  );

  it.each([
    { lean: true, restored: false },
    { lean: true, restored: true },
    { lean: false, restored: false },
    { lean: false, restored: true },
  ])(
    "re-pins omitted Tool Search limits when Lean changes (lean=$lean, restored=$restored)",
    async ({ lean, restored }) => {
      const entries: SessionEntry[] = [];
      const first = searchTurn(lean, entries);
      expect(first.limit).toBe(lean ? 5 : 8);
      await expectSearchBatchLimit(first.search, first.limit);
      await persistSearchSurface(entries);
      const original = structuredClone(entries[0]);
      if (restored) {
        fixture.reload();
      }
      const next = searchTurn(!lean, entries);
      expect(next.limit).toBe(lean ? 8 : 5);
      expect(next.policy).not.toBe(first.policy);
      await expectSearchBatchLimit(next.search, next.limit);
      await persistSearchSurface(entries);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual(original);
      expect(searchTurn(!lean, entries).policy).toBe(next.policy);
      await persistSearchSurface(entries);
      expect(entries).toHaveLength(2);
      fixture.reload();
      const reloaded = searchTurn(!lean, entries);
      expect(reloaded.policy).toBe(next.policy);
      await expectSearchBatchLimit(reloaded.search, next.limit);
      await persistSearchSurface(entries);
      expect(entries).toHaveLength(2);
    },
  );

  it("retains the search pin when explicit controls keep the effective limit stable", async () => {
    const entries: SessionEntry[] = [];
    const controls = { enabled: true, mode: "tools" as const, searchDefaultLimit: 6 };
    const first = searchTurn(true, entries, controls);
    expect(first.limit).toBe(6);
    await persistSearchSurface(entries);
    fixture.reload();
    const next = searchTurn(false, entries, controls);
    expect(next.limit).toBe(6);
    expect(next.policy).toBe(first.policy);
    await expectSearchBatchLimit(next.search, 6);
    await persistSearchSurface(entries);
    expect(entries).toHaveLength(1);
  });

  function persistDetachedSurface(sessionManager: SessionManager, route: string) {
    fixture.prepare("Base.", [], route).commit();
    return persistSessionSystemPrompt(fixture.state, (type, data) =>
      sessionManager.appendCustomEntryAsync(type, data),
    );
  }

  function searchFlush(
    sessionManager: SessionManager,
    input: ReturnType<typeof searchAttempt> | ReturnType<typeof sizedAttempt>,
  ) {
    return prepareMemoryFlushPrefix(
      {
        ...input,
        sessionManager,
        sessionPersistence: "detached",
        prompt: "Save.",
      } as EmbeddedRunAttemptParams,
      "main",
    );
  }

  it("rejects a detached flush pin for different equal-limit placement", async () => {
    const sessionManager = SessionManager.inMemory();
    searchTurn(false, [], undefined, 7_000_000_000);
    await persistDetachedSurface(sessionManager, searchRoute);
    fixture.reload();
    expect(searchFlush(sessionManager, sizedAttempt(20_000_000_000))?.memoryFlushPin.prefix).toBe(
      "Base.",
    );
    expect(searchFlush(sessionManager, sizedAttempt(21_000_000_000))).toBeUndefined();
  });

  it.each([true, false])(
    "reuses a detached search flush pin only while its effective limit matches (lean=%s)",
    async (lean) => {
      const sessionManager = SessionManager.inMemory();
      searchTurn(lean, []);
      await persistDetachedSurface(sessionManager, searchRoute);
      const flush = (currentLean: boolean, supportsTools = true) =>
        searchFlush(sessionManager, {
          ...searchAttempt(currentLean),
          model: { ...searchModel, compat: { ...searchModel.compat, supportsTools } },
        });
      expect(flush(lean)?.memoryFlushPin.prefix).toBe("Base.");
      fixture.reload();
      expect(flush(lean)?.memoryFlushPin.prefix).toBe("Base.");
      expect(flush(!lean)).toBeUndefined();
      expect(flush(lean, false)).toBeUndefined();
    },
  );

  const preLimitToolPolicy = "7a2d5c3f017b26bc99f12b36c39fb00c8502b1b9ea1b192bfe3123354d8a6c0d";
  function preLimitCheckpoint(tools: ReturnType<typeof definitions>, route = searchRoute) {
    const prefix = "Legacy instruction.\n\n## Skills\nKeep this section.";
    return {
      ...entryMetadata,
      type: "custom" as const,
      id: "pre-limit-checkpoint",
      customType: "openclaw.system-prompt",
      data: {
        prefix,
        hash: sha256Hex(prefix),
        renderedPrefix: prefix,
        routeKey: route,
        historyId: null,
        restart: true,
        toolPolicy: preLimitToolPolicy,
        tools: structuredClone(tools),
      },
    } satisfies SessionEntry;
  }

  it.each(["selected", "wire-b"])(
    "upgrades an eight-slot prompt checkpoint for %s once",
    async (wireModel) => {
      // v2026.12.14 stored the selected model only. This fixture must not use the new writer.
      const route = {
        provider: "fixture",
        model: "selected",
        api: "test",
        baseUrl: "https://fixture.example",
      };
      const parts = [
        route.provider,
        route.model,
        route.api,
        route.baseUrl,
        false,
        null,
        null,
        null,
      ];
      const saved = preLimitCheckpoint(definitions([tool("read")]), JSON.stringify(parts));
      const original = JSON.stringify(saved);
      const entries: SessionEntry[] = [saved];
      const direct = wireModel === route.model;
      const key = buildSystemPromptRouteKey({ ...route, wireModel });
      expect(key).toBe(JSON.stringify(direct ? parts : [...parts, wireModel]));
      const prompt = direct ? saved.data.prefix : "New instructions.";
      const name = direct ? "read" : "search";
      const restore = async () => {
        fixture.reload();
        expect(names(surface([tool(name)], entries, key, saved.data.toolPolicy))).toEqual([name]);
        const prepared = fixture.prepare(prompt, entries, key);
        expect(prepared.systemPrompt).toBe(prompt);
        prepared.commit();
        await fixture.persist(entries);
        expect(JSON.stringify(entries[0])).toBe(original);
        // Direct routes refresh missing tool binding metadata. Aliases replace the whole pin.
        expect(entries).toHaveLength(2);
        expect(entries[1]).toMatchObject({
          data: { routeKey: key, tools: [{ name, mcpIdentity: null }] },
        });
        return prepared.seriesStatus;
      };
      expect(await restore()).toBe(direct ? "pinned" : "restarted:route:wireModel");
      expect(await restore()).toBe("pinned");
    },
  );

  it("upgrades the v2026.12.12 search policy once even at the same default limit", async () => {
    const attempt = searchAttempt(false);
    const runtime = createAgentHarnessToolSurfaceRuntimeCore({
      ...attempt,
      modelProvider: attempt.provider,
      modelToolsEnabled: true,
    });
    onTestFinished(runtime.cleanup);
    expect(runtime.plan.codeModeControlsEnabled).toBe(false);
    expect(runtime.plan.toolSearchControlsEnabled).toBe(true);
    expect(runtime.plan.toolSearchConfig.searchDefaultLimit).toBe(8);
    const built = runtime.compactTools([tool("read"), tool("write")]).tools;
    const stored = preLimitCheckpoint(definitions(built));
    const serialized = JSON.stringify(stored);
    const entries: SessionEntry[] = [structuredClone(stored)];
    const sessionManager = SessionManager.inMemory();
    await sessionManager.appendCustomEntryAsync(stored.customType, stored.data);
    const flush = () => searchFlush(sessionManager, attempt);
    fixture.reload();
    expect(readToolSurfaceCheckpoint(entries)).toMatchObject({
      prefix: stored.data.prefix,
      toolPolicy: preLimitToolPolicy,
      tools: stored.data.tools,
    });
    expect(
      hasSessionToolPin({
        state: fixture.state,
        entries,
        routeKey: searchRoute,
        toolPolicy: preLimitToolPolicy,
      }),
    ).toBe(true);
    expect(flush()).toBeUndefined();

    const current = searchTurn(false, entries);
    expect(current.limit).toBe(8);
    expect(current.policy).not.toBe(preLimitToolPolicy);
    await expectSearchBatchLimit(current.search, 8);
    const commitPinnedPrompt = () => {
      const prompt = fixture.prepare(stored.data.prefix, entries, searchRoute);
      expect(prompt).toMatchObject({
        restart: false,
        seriesStatus: "pinned",
        systemPrompt: stored.data.prefix,
      });
      expect(prompt.update).toBeUndefined();
      prompt.commit();
    };
    const persistBoth = () =>
      persistSessionSystemPrompt(fixture.state, async (type, data) => {
        checkpointWriter(entries)(type, data);
        await sessionManager.appendCustomEntryAsync(type, data);
      });
    commitPinnedPrompt();
    await persistBoth();
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries[0])).toBe(serialized);
    expect(entries[1]).toMatchObject({
      customType: "openclaw.system-prompt",
      data: {
        prefix: stored.data.prefix,
        hash: stored.data.hash,
        renderedPrefix: stored.data.renderedPrefix,
        toolPolicy: current.policy,
      },
    });
    const description = stored.data.tools.find((entry) => entry.name === "tool_describe");
    expect(description).toBeDefined();
    expect(readToolSurfaceCheckpoint(entries)?.tools).toContainEqual({
      ...description,
      mcpIdentity: null,
    });
    expect(flush()?.memoryFlushPin.prefix).toBe(stored.data.prefix);

    fixture.reload();
    expect(searchTurn(false, entries).policy).toBe(current.policy);
    commitPinnedPrompt();
    await persistBoth();
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries[0])).toBe(serialized);
    expect(flush()?.memoryFlushPin.prefix).toBe(stored.data.prefix);
  });

  it.each([
    { checkpoint: "v2026.12.12", withIdentity: false, expectedEntries: 2 },
    { checkpoint: "pre-limit", withIdentity: true, expectedEntries: 1 },
  ])(
    "retains the direct $checkpoint policy and detached tools without active search",
    async ({ withIdentity, expectedEntries }) => {
      const attempt = searchAttempt(false);
      const runtime = createAgentHarnessToolSurfaceRuntimeCore({
        ...attempt,
        modelProvider: attempt.provider,
        modelToolsEnabled: true,
        disableToolSearch: true,
      });
      onTestFinished(runtime.cleanup);
      expect(runtime.plan.codeModeControlsEnabled).toBe(false);
      expect(runtime.plan.toolSearchControlsEnabled).toBe(false);
      const route = buildSystemPromptRouteKey({
        provider: searchModel.provider,
        model: searchModel.id,
        api: searchModel.api,
        baseUrl: searchModel.baseUrl,
        harness: "openclaw",
        surface: "direct",
      });
      const built = runtime.compactTools([tool("read"), tool("write")]).tools;
      const directTools = definitions(built);
      const savedTools = directTools.map((definition) => ({ ...definition, mcpIdentity: null }));
      const stored = preLimitCheckpoint(withIdentity ? savedTools : directTools, route);
      const serialized = JSON.stringify(stored);
      const entries: SessionEntry[] = [structuredClone(stored)];
      const sessionManager = SessionManager.inMemory();
      await sessionManager.appendCustomEntryAsync(stored.customType, stored.data);
      const flush = () => searchFlush(sessionManager, attempt)?.memoryFlushPin;
      const initial = flush();
      expect(initial?.prefix).toBe(stored.data.prefix);
      expect(initial?.tools).toEqual(stored.data.tools);
      for (let load = 0; load < 2; load++) {
        fixture.reload();
        const policy = selectSessionToolPolicyDigest(
          attempt,
          "main",
          undefined,
          () => true,
          runtime.plan,
        );
        expect(policy).toBe(preLimitToolPolicy);
        expect(definitions(surface(built, entries, route, policy))).toEqual(directTools);
        const prompt = fixture.prepare(stored.data.prefix, entries, route);
        expect(prompt).toMatchObject({ restart: false, systemPrompt: stored.data.prefix });
        expect(prompt.update).toBeUndefined();
        prompt.commit();
        await persistSessionSystemPrompt(fixture.state, async (type, data) => {
          checkpointWriter(entries)(type, data);
          await sessionManager.appendCustomEntryAsync(type, data);
        });
        expect(entries).toHaveLength(expectedEntries);
        expect(JSON.stringify(entries[0])).toBe(serialized);
        const checkpoint = readToolSurfaceCheckpoint(entries);
        expect(checkpoint?.toolPolicy).toBe(preLimitToolPolicy);
        expect(checkpoint?.tools).toEqual(savedTools);
        const detached = flush();
        expect(detached?.prefix).toBe(stored.data.prefix);
        expect(detached?.tools).toEqual(savedTools);
      }
    },
  );

  function codeModeAttempt(defaults: Partial<CodeModeConfig>, config: OpenClawConfig = {}) {
    const base = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });
    const modelProfile = { ...base, codeMode: { defaults, origins: {} } };
    return {
      config,
      provider: "fixture",
      modelId: "model",
      model: { compat: { codeMode: "preferred" } },
      runtimePlan: { modelProfile },
    };
  }

  it.each([false, true])(
    "re-pins the advertised Code Mode limits with the current handler (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const turn = (defaults: Partial<CodeModeConfig>) => {
        const attempt = codeModeAttempt(defaults);
        const runtime = createAgentHarnessToolSurfaceRuntimeCore({
          ...attempt,
          modelProvider: attempt.provider,
          modelToolsEnabled: true,
        });
        onTestFinished(runtime.cleanup);
        const built = runtime.compactTools([tool("read")]).tools;
        const policy = selectSessionToolPolicyDigest(
          attempt,
          "main",
          undefined,
          () => false,
          runtime.plan,
        );
        const pinned = surface(built, entries, routeKey, policy);
        const execTool = pinned.find((item) => item.name === "exec")!;
        const waitTool = pinned.find((item) => item.name === "wait")!;
        const current = built.find((item) => item.name === "exec")!;
        expect(execTool.description).toBe(current.description);
        expect(execTool.execute).toBe(current.execute);
        return { policy, execTool, waitTool };
      };
      const first = turn({});
      expect(first.policy).toBe(resolveSessionToolPolicyDigest({}, "main"));
      await persist(entries);
      const original = structuredClone(entries[0]);
      if (restored) {
        fixture.reload();
      }
      const limits = { timeoutMs: 15000, maxOutputBytes: 1024, maxSnapshotBytes: 2048 };
      const next = turn(limits);
      expect(next.policy).not.toBe(first.policy);
      expect(next.execTool.execute).not.toBe(first.execTool.execute);
      expect(next.execTool.description).toContain("15000 ms");
      expect(next.execTool.description).toContain("Cell reply inbox: 2048 bytes");
      expect(next.execTool.description).toContain("Output/value/errors share 1024 bytes");
      const result = await runUntilCompleted({ ...next, code: 'text("x".repeat(2048));' });
      expect(result).toMatchObject({ status: "completed", output: [{ truncated: true }] });
      await persist(entries);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual(original);
      fixture.reload();
      expect(turn(limits).policy).toBe(next.policy);
      await persist(entries);
      expect(entries).toHaveLength(2);
    },
  );

  it.each(["direct", "code-mode:project-move"])(
    "checks memory flush limits against the saved %s surface before tool planning",
    async (savedSurface) => {
      const sessionManager = SessionManager.inMemory();
      const model = makeProviderModelFixture({
        id: "model",
        provider: "fixture",
        api: "openai-responses",
        baseUrl: "https://example.test",
      });
      function attempt(timeoutMs: number) {
        return {
          ...codeModeAttempt({ enabled: true, timeoutMs }),
          model,
          sessionManager,
          sessionPersistence: "detached",
          prompt: "Save.",
        } as EmbeddedRunAttemptParams;
      }
      const route = buildSystemPromptRouteKey({
        provider: model.provider,
        model: model.id,
        api: model.api,
        baseUrl: model.baseUrl,
        harness: "openclaw",
        surface: savedSurface,
      });
      const direct = savedSurface === "direct";
      const policy = direct
        ? resolveSessionToolPolicyDigest({}, "main")
        : selectSessionToolPolicyDigest(attempt(1234), "main", undefined, () => false);
      const tools = direct ? [tool("read"), tool("write")] : [tool("exec"), tool("wait")];
      surface(tools, [], route, policy);
      await persistDetachedSurface(sessionManager, route);
      const flush = (timeoutMs: number) => prepareMemoryFlushPrefix(attempt(timeoutMs), "main");
      expect(flush(1234)?.memoryFlushPin.prefix).toBe("Base.");
      expect(flush(5678)?.memoryFlushPin.prefix).toBe(direct ? "Base." : undefined);
    },
  );

  it("changes the pin only for effective, advertised Code Mode limits", () => {
    const policy = (defaults: Partial<CodeModeConfig>, config?: OpenClawConfig) => {
      const attempt = codeModeAttempt(defaults, config);
      return selectSessionToolPolicyDigest(attempt, "main", undefined, () => false);
    };
    const base = resolveSessionToolPolicyDigest({}, "main");
    expect(policy({ enabled: false, timeoutMs: 1234 })).toBe(base);
    expect(policy({ maxSearchLimit: 2 })).toBe(base);
    expect(policy({ memoryLimitBytes: 32 * 1024 * 1024 })).toBe(base);
    expect(policy({ timeoutMs: 1 })).toBe(policy({ timeoutMs: 100 }));
    expect(policy({ timeoutMs: 1 })).not.toBe(base);
    expect(policy({ maxOutputBytes: 1024 })).not.toBe(base);
    const smaller = 2 * 1024 * 1024;
    expect(policy({ memoryLimitBytes: smaller })).toBe(policy({ maxSnapshotBytes: smaller }));
    expect(policy({ maxSnapshotBytes: smaller })).not.toBe(base);
    const config = {
      tools: { codeMode: { enabled: true, timeoutMs: 5678, maxSnapshotBytes: 96 * 1024 * 1024 } },
    };
    const configured = resolveSessionToolPolicyDigest(config, "main");
    expect(policy({ timeoutMs: 1234 }, config)).toBe(configured);
    expect(policy({ memoryLimitBytes: 32 * 1024 * 1024 }, config)).not.toBe(configured);
  });

  it("keeps owner and participant digests when Code Mode controls are unavailable", () => {
    const attempt = codeModeAttempt({ timeoutMs: 1234 });
    const runtime = createAgentHarnessToolSurfaceRuntimeCore({
      ...attempt,
      modelProvider: attempt.provider,
      modelToolsEnabled: false,
    });
    onTestFinished(runtime.cleanup);
    const guest = { kind: "send", profileId: "guest", sessionKey: "agent:main:shared" } as const;
    for (const ceiling of [undefined, guest]) {
      const policy = selectSessionToolPolicyDigest(
        attempt,
        "main",
        ceiling,
        () => true,
        runtime.plan,
      );
      expect(policy).toBe(resolveSessionToolPolicyDigest({}, "main", undefined, ceiling));
    }
  });

  it.each([false, true])(
    "lets participants reuse but never start the owner's pin (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const ceiling = {
        kind: "send" as const,
        profileId: "guest",
        sessionKey: "agent:main:shared",
        tools: ["read", "ls"],
      };
      const attempt = { provider: "openai", modelId: "gpt-5.4" };
      const sharedPolicy = resolveSessionToolPolicyDigest({}, "main");
      const participantPolicy = resolveSessionToolPolicyDigest({}, "main", undefined, ceiling);
      expect(participantPolicy).not.toBe(sharedPolicy);
      expect(
        resolveSessionToolPolicyDigest({}, "main", undefined, { ...ceiling, permission: "full" }),
      ).not.toBe(participantPolicy);
      const select = (
        participationCeiling?: typeof ceiling,
        built: readonly string[] = [],
        codeModeOverride?: boolean,
      ) =>
        selectSessionToolPolicyDigest(
          { ...attempt, codeModeOverride },
          "main",
          participationCeiling,
          (toolPolicy) =>
            hasSessionToolPin({
              state: fixture.state,
              routeKey,
              toolPolicy,
              entries,
              coveredToolNames: built,
            }),
        );
      const owner = ["exec", "ls", "message", "read"] as const;
      const participant = ["ls", "read"] as const;
      for (const [participationCeiling, built, policy, listed] of [
        [ceiling, participant, participantPolicy, participant],
        [undefined, owner, sharedPolicy, owner],
        [ceiling, participant, sharedPolicy, owner],
      ] as const) {
        expect(select(participationCeiling, built)).toBe(policy);
        const tools = surface(
          built.map((name) => tool(name)),
          entries,
          routeKey,
          policy,
        );
        expect(names(tools)).toEqual(listed);
        await persist(entries);
        if (restored) {
          fixture.reload();
        }
      }
      expect(select(ceiling, ["read", "skills_read"])).toBe(participantPolicy);
      expect(select(ceiling, participant, true)).toBe(participantPolicy);
      expect(select(undefined, owner, true)).toBe(sharedPolicy);
      const quickjs = { tools: { codeMode: { enabled: true, executor: "quickjs" as const } } };
      const denied = { ...quickjs, plugins: { deny: ["code-mode-quickjs"] } };
      const pinned = (config: typeof denied | typeof quickjs) =>
        selectSessionToolPolicyDigest({ ...attempt, config }, "main", ceiling, () => true);
      expect(pinned(quickjs)).toBe(resolveSessionToolPolicyDigest(quickjs, "main"));
      expect(pinned(denied)).toBe(
        resolveSessionToolPolicyDigest(denied, "main", undefined, ceiling),
      );
      expect(
        selectSessionToolPolicyDigest(
          { ...attempt, config: quickjs },
          "main",
          ceiling,
          () => false,
        ),
      ).toBe(resolveSessionToolPolicyDigest(quickjs, "main", undefined, ceiling));
    },
  );

  it("keeps pins saved before participant series working after the upgrade", async () => {
    const savedOwnerPolicy = "7a2d5c3f017b26bc99f12b36c39fb00c8502b1b9ea1b192bfe3123354d8a6c0d";
    const savedParticipantPolicy =
      "fb1a9bfc6e60b2e0b113897abb07ebe5ffa6080d0ca17d358a69d4ab9377e085";
    const ceiling = {
      kind: "send" as const,
      profileId: "guest",
      sessionKey: "agent:main:shared",
      tools: ["read", "ls"],
    };
    const sharedPolicy = resolveSessionToolPolicyDigest({}, "main");
    const participantPolicy = resolveSessionToolPolicyDigest({}, "main", undefined, ceiling);
    expect(sharedPolicy).toBe(savedOwnerPolicy);
    expect(participantPolicy).not.toBe(savedParticipantPolicy);
    const select = (entries: SessionEntry[], built: readonly string[]) =>
      selectSessionToolPolicyDigest(
        { provider: "openai", modelId: "gpt-5.4" },
        "main",
        ceiling,
        (toolPolicy) =>
          hasSessionToolPin({
            state: fixture.state,
            routeKey,
            toolPolicy,
            entries,
            coveredToolNames: built,
          }),
      );
    const owner = ["exec", "ls", "message", "read"];
    const ownerEntries: SessionEntry[] = [];
    surface(
      owner.map((name) => tool(name)),
      ownerEntries,
      routeKey,
      savedOwnerPolicy,
    );
    await persist(ownerEntries);
    fixture.reload();
    expect(select(ownerEntries, ["ls", "read"])).toBe(sharedPolicy);
    expect(
      names(surface([tool("ls"), tool("read")], ownerEntries, routeKey, sharedPolicy)),
    ).toEqual(owner);
    expect(names(surface([tool("read")], ownerEntries, routeKey, sharedPolicy))).toEqual(owner);

    fixture.reload();
    const participantEntries: SessionEntry[] = [];
    surface([tool("ls"), tool("read")], participantEntries, routeKey, savedParticipantPolicy);
    await persist(participantEntries);
    fixture.reload();
    const built = ["ls", "read", "skills_read"];
    expect(select(participantEntries, built)).toBe(participantPolicy);
    expect(
      names(
        surface(
          built.map((name) => tool(name)),
          participantEntries,
          routeKey,
          participantPolicy,
        ),
      ),
    ).toEqual(built);
  });

  it.each([false, true])(
    "retains pinned definitions across an allowlist reorder (restored=%s)",
    async (restored) => {
      const entries: SessionEntry[] = [];
      const policy = (allow: string[]) =>
        resolveSessionToolPolicyDigest({ tools: { allow } }, "main");
      const allow = ["read", "exec"];
      const original = policy(allow);
      expect(allow).toEqual(["read", "exec"]);
      const first = surface([tool("read", "Original"), tool("exec")], entries, routeKey, original);
      await persist(entries);
      if (restored) {
        fixture.reload();
      }

      const current = tool("read", "Changed");
      const reordered = policy(allow.toReversed());
      expect(reordered).toBe(original);
      const next = surface([tool("exec"), current], entries, routeKey, reordered);
      expect(definitions(next)).toEqual(definitions(first));
      expect(next.find((entry) => entry.name === "read")?.execute).toBe(current.execute);
      expect(definitions(surface([current], entries, routeKey, policy(["read"])))).toEqual(
        definitions([current]),
      );
    },
  );

  it("drops pinned tools when the tool policy changes", () => {
    surface([tool("read"), tool("exec")]);
    expect(surface([tool("read")], [], routeKey, "policy-b").map((entry) => entry.name)).toEqual([
      "read",
    ]);
  });

  it("starts a new pin for another route", () => {
    surface([tool("read"), tool("gateway")]);
    expect(surface([tool("read")], [], "anthropic/claude-opus-5/anthropic-messages")).toHaveLength(
      1,
    );
  });

  it("keeps the pinned description when only sibling guidance changes", async () => {
    surface([tool("exec", "Run commands. No sleep loops; use automations."), tool("automations")]);
    const eventTurn = surface([tool("exec", "Run commands.")]);
    const exec = eventTurn.find((entry) => entry.name === "exec")!;
    expect(exec.description).toBe("Run commands. No sleep loops; use automations.");
    expect(JSON.stringify((await exec.execute("x", {})).content)).toContain("exec ran");
  });
});

describe("embedded session active project keys", () => {
  it("promotes repeated keys while retaining other recently active projects", () => {
    expect(prepare("session-lru", "repo-a")).toEqual(["repo-a"]);
    expect(prepare("session-lru", "repo-b")).toEqual(["repo-b", "repo-a"]);
    expect(prepare("session-lru", "repo-a")).toEqual(["repo-a", "repo-b"]);
  });

  it("evicts the least-recent project beyond the four-key cap", () => {
    for (const key of ["repo-a", "repo-b", "repo-c", "repo-d", "repo-e"]) {
      prepare("session-cap", key);
    }
    expect(prepare("session-cap", null)).toEqual(["repo-e", "repo-d", "repo-c", "repo-b"]);
  });

  it("keeps single-repository sessions identical and isolated", () => {
    expect(prepare("session-one", "repo-a")).toEqual(["repo-a"]);
    expect(prepare("session-one", null)).toEqual(["repo-a"]);
    expect(prepare("session-two", null)).toEqual([]);
  });
});
