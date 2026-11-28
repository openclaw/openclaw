import path from "node:path";
import { expect, it, vi } from "vitest";
import { upsertAcpSessionMeta } from "../../acp/runtime/session-meta.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
        client: null,
        io: createAgentTurnIo(vi.fn()),
      });
      expect(result).toBeDefined();
      expect(result?.inputProvenance?.sourceRole).toBe(expectedRole);
    });
  },
);

it.each([
  { name: "parent", source: "parent", trusted: true, visibleSpawn: true, related: true },
  { name: "peer", source: "peer", trusted: true, visibleSpawn: true, related: false },
  { name: "unattested", source: "parent", trusted: false, visibleSpawn: true, related: false },
  { name: "operator child", source: "parent", trusted: true, visibleSpawn: false, related: false },
])("renders $name follow-up with the inter-session warning", async (spec) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { main: {} } } };
    await state.writeConfig(cfg);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
    const parent = "agent:main:dashboard:parent";
    const sender = `agent:main:dashboard:${spec.source}`;
    const child = "agent:main:dashboard:child";
    await replaceSessionEntry(
      { agentId: "main", storePath, sessionKey: sender },
      { sessionId: "sender-id", updatedAt: 1 },
    );
    await replaceSessionEntry(
      { agentId: "main", storePath, sessionKey: child },
      {
        // A reset changes the incarnation, not the stable spawning-parent key.
        sessionId: "replacement-child-id",
        lifecycleRevision: "replacement-child-revision",
        updatedAt: 2,
        parentSessionKey: parent,
        ...(spec.visibleSpawn
          ? { spawnedBy: parent, spawnDepth: 1, createdVia: "spawn" as const }
          : { createdVia: "operator" as const }),
      },
    );
    const context = createAgentTurnTestContext();
    context.getRuntimeConfig = () => cfg;
    const message = "Save the demo profile.";
    const result = await prepareAgentRequestPreflight({
      request: {
        message,
        sessionKey: child,
        idempotencyKey: "lineage-run",
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "sessions_send",
          sourceSessionKey: sender,
        },
      },
      context,
      client: {
        connect: { client: { mode: "backend" } },
        internal: { localBackendClient: spec.trusted },
      } as never,
      io: createAgentTurnIo(vi.fn()),
    });
    expect(result?.inputProvenance?.sourceRelation).toBe(spec.related ? "parent" : undefined);
    const prompt = annotateInterSessionPromptText(message, result?.inputProvenance);
    expect(prompt).toContain("not a direct end-user instruction");
    expect(prompt.includes("sourceRelation=parent")).toBe(spec.related);
    expect(prompt).not.toContain("Spawning-parent assignment");
  });
});
