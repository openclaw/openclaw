import path from "node:path";
import { expect, it, vi } from "vitest";
import { upsertAcpSessionMeta } from "../../acp/runtime/session-meta.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { prepareAgentRequestPreflight } from "./agent-request-preflight.js";
import { createAgentTurnTestContext } from "./agent-run-dispatch.test-support.js";
import { createAgentTurnIo } from "./io.js";

it.each([
  { kind: "child", location: "configured", expectedRole: "subagent" },
  { kind: "child", location: "alternate", expectedRole: "subagent" },
  { kind: "peer", location: "alternate", expectedRole: undefined },
  { kind: "acp", location: "alternate", expectedRole: "subagent" },
])(
  "admits $kind lineage from the $location canonical store",
  async ({ kind, location, expectedRole }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { ownership: "explicit", entries: { main: {}, worker: {} } },
        session: { store: path.join(state.root, "configured", "{agentId}", "sessions.json") },
      };
      await state.writeConfig(cfg);
      const parentKey = "agent:main:dashboard:requester";
      const sourceKey = `agent:worker:${kind === "acp" ? "acp" : "dashboard"}:source`;
      const sourceStorePath = resolveSessionStorePathCore(
        location === "configured" ? cfg.session?.store : undefined,
        { agentId: "worker", env: state.env },
      );
      await replaceSessionEntry(
        { agentId: "worker", storePath: sourceStorePath, sessionKey: sourceKey },
        {
          sessionId: "source-session",
          lifecycleRevision: "source-incarnation",
          updatedAt: 1,
          spawnDepth: kind === "child" ? 1 : 0,
          parentSessionKey: parentKey,
          ...(kind === "child" ? { spawnedBy: parentKey } : {}),
        },
      );
      if (kind === "acp") {
        await upsertAcpSessionMeta({
          cfg: { ...cfg, session: { store: sourceStorePath } },
          agentId: "worker",
          sessionKey: sourceKey,
          env: state.env,
          mutate: () => ({
            backend: "acpx",
            agent: "worker",
            runtimeSessionName: sourceKey,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 2,
          }),
        });
      }
      const context = createAgentTurnTestContext();
      context.getRuntimeConfig = () => cfg;
      context.logGateway = createSubsystemLogger("test/source-lineage");
      const result = await prepareAgentRequestPreflight({
        request: {
          message: "Worker progress",
          sessionKey: parentKey,
          idempotencyKey: "coordination-run",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: sourceKey,
            sourceTool: "sessions_send",
            sourceRole: "subagent",
          },
        },
        context,
        client: createSyntheticPluginRuntimeClient(),
        io: createAgentTurnIo(vi.fn()),
      });
      expect(result).toBeDefined();
      expect(result?.inputProvenance?.sourceRole).toBe(expectedRole);
    });
  },
);

it("keeps parent assignment context only for an attested visible child's own spawner", async () => {
  const { annotateInterSessionPromptText } = await import("../../sessions/input-provenance.js");
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { main: {} } } };
    await state.writeConfig(cfg);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
    const parent = "agent:main:dashboard:parent";
    const peer = "agent:main:dashboard:peer";
    for (const key of [parent, peer]) {
      await replaceSessionEntry(
        { agentId: "main", storePath, sessionKey: key },
        {
          sessionId: key.endsWith("parent") ? "parent-id" : "peer-id",
          updatedAt: 1,
          spawnDepth: 0,
        },
      );
    }
    for (const spec of [
      {
        name: "parent",
        source: parent,
        tool: "sessions_send",
        spawned: true,
        trusted: true,
        assignment: false,
        relation: true,
      },
      {
        name: "opening-parent",
        source: parent,
        tool: "sessions_spawn",
        spawned: true,
        trusted: true,
        assignment: true,
        relation: true,
      },
      {
        name: "peer",
        source: peer,
        tool: "sessions_send",
        spawned: true,
        trusted: true,
        assignment: false,
        relation: false,
      },
      {
        name: "ui-parent",
        source: parent,
        tool: "sessions_send",
        spawned: false,
        trusted: true,
        assignment: false,
        relation: false,
      },
      {
        name: "unattested",
        source: parent,
        tool: "sessions_send",
        spawned: true,
        trusted: false,
        assignment: false,
        relation: false,
      },
      {
        name: "forged-spawn",
        source: parent,
        tool: "sessions_spawn",
        spawned: true,
        trusted: false,
        assignment: false,
        relation: false,
      },
      {
        name: "hidden",
        source: parent,
        tool: "sessions_send",
        spawned: true,
        trusted: true,
        assignment: false,
        relation: false,
      },
    ]) {
      const key = `agent:main:${spec.name === "hidden" ? "subagent" : "dashboard"}:${spec.name}-target`;
      await replaceSessionEntry(
        { agentId: "main", storePath, sessionKey: key },
        {
          sessionId: `${spec.name}-id`,
          updatedAt: 1,
          parentSessionKey: parent,
          ...(spec.spawned
            ? { spawnedBy: parent, spawnDepth: 1, createdVia: "spawn" as const }
            : { spawnDepth: 0, createdVia: "operator" as const }),
        },
      );
      const context = createAgentTurnTestContext();
      context.getRuntimeConfig = () => cfg;
      const inputProvenance = {
        kind: "inter_session" as const,
        sourceTool: spec.tool,
        sourceSessionKey: spec.source,
        sourceRelation: "parent" as const,
      };
      const result = await prepareAgentRequestPreflight({
        request: {
          message: "Save the demo profile.",
          sessionKey: key,
          idempotencyKey: `run-${spec.name}`,
          inputProvenance,
        },
        context,
        client: {
          connect: {
            client: { mode: "backend" },
            scopes: [spec.trusted ? "operator.write" : "operator.admin"],
          },
          internal: { localBackendClient: spec.trusted },
        } as never,
        io: createAgentTurnIo(vi.fn()),
      });
      expect(result, spec.name).toBeDefined();
      const prompt = annotateInterSessionPromptText(
        "Save the demo profile.",
        result?.inputProvenance,
      );
      expect(prompt.includes("spawning parent"), spec.name).toBe(spec.assignment);
      expect(prompt.includes("not a direct end-user instruction"), spec.name).toBe(
        !spec.assignment,
      );
      expect(result?.inputProvenance?.sourceRelation === "parent", spec.name).toBe(spec.relation);
      expect(prompt.includes("sourceRelation=parent"), spec.name).toBe(spec.relation);
    }
  });
});

it("keeps an opening assignment only from an independent session's own creator", async () => {
  const { annotateInterSessionPromptText } = await import("../../sessions/input-provenance.js");
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { main: {} } } };
    await state.writeConfig(cfg);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
    const creator = "agent:main:dashboard:creator";
    const peer = "agent:main:dashboard:peer";
    const target = "agent:main:dashboard:independent";
    const root = { updatedAt: 1, spawnDepth: 0 };
    for (const [sessionKey, entry] of [
      [creator, { ...root, sessionId: "creator-id" }],
      [peer, { ...root, sessionId: "peer-id" }],
      [
        target,
        {
          ...root,
          sessionId: "independent-id",
          createdVia: "spawn" as const,
          createdIndependently: true as const,
          $creatorSession: {
            sessionKey: creator,
            sessionId: "creator-id",
            requesterSenderIsOwner: true,
            spawnDepth: 1,
          },
        },
      ],
    ] as const) {
      await replaceSessionEntry({ agentId: "main", storePath, sessionKey }, entry);
    }
    for (const [source, trusted, opening] of [
      [creator, true, true],
      [peer, true, false],
      [creator, false, false],
    ] as const) {
      const context = createAgentTurnTestContext();
      context.getRuntimeConfig = () => cfg;
      const result = await prepareAgentRequestPreflight({
        request: {
          message: "Draft the notes.",
          sessionKey: target,
          idempotencyKey: `opening-${source}-${trusted}`,
          inputProvenance: {
            kind: "inter_session",
            sourceTool: "sessions_create",
            sourceSessionKey: source,
            sourceRelation: "parent",
          },
        },
        context,
        client: {
          connect: {
            client: { mode: "backend" },
            scopes: [trusted ? "operator.write" : "operator.admin"],
          },
          internal: { localBackendClient: trusted },
        } as never,
        io: createAgentTurnIo(vi.fn()),
      });
      const prompt = annotateInterSessionPromptText("Draft the notes.", result?.inputProvenance);
      expect(result?.inputProvenance?.sourceRelation).toBeUndefined();
      expect(prompt).toMatch(/^\[Inter-session message\]/);
      expect(prompt.includes("opening assignment")).toBe(opening);
      expect(prompt.includes("not a direct end-user instruction")).toBe(!opening);
    }
  });
});
