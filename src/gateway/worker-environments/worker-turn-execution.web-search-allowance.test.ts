import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { executeWorkerInference } from "./inference.js";
import { WorkerRunnerCapacityError, type WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  createWorkerSessionTurnPlacementProvider,
  createWorkerTurnTunnel,
  credential,
  placements,
  reconcileUnchangedLocalWorkspace,
  SESSION_ID,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
  unusedEnvironments,
} from "./worker-turn-launcher.test-support.js";

const transport = vi.hoisted(() => ({ requests: [] as Record<string, unknown>[] }));
// mock-isolation: Capture the OpenAI Responses request without a network call.
vi.mock("openai", () => ({
  default: class {
    responses = {
      create: (payload: Record<string, unknown>) => {
        transport.requests.push(payload);
        return {
          withResponse: async () => ({
            response: new Response(null, { status: 200 }),
            data: (async function* () {
              yield {
                type: "response.completed",
                response: {
                  id: "resp_worker_web_search",
                  status: "completed",
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
                },
              };
            })(),
          }),
        };
      },
    };
  },
}));

afterAll(closeStateDatabaseForTest);

function hostedWebSearchRequested(payload: Record<string, unknown> | undefined): boolean {
  const tools = Array.isArray(payload?.tools) ? payload.tools : [];
  return tools.some(
    (tool) =>
      typeof tool === "object" && tool !== null && "type" in tool && tool.type === "web_search",
  );
}

describe("worker inference hosted web search follows the turn's allowance", () => {
  beforeEach(setupWorkerTurnLauncherTest);
  afterEach(() => cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

  it.each([
    { scenario: "turn that may call web_search", expected: true },
    { scenario: "completion turn that may not call web_search", expected: false },
  ] as const)(
    "requests hosted search only for a turn that may call web_search ($scenario)",
    async ({ expected }) => {
      await seedActivePlacement();
      const environment = attachedEnvironment();
      const input = turn("web-search-" + (expected ? "callable" : "refused"));
      const handoff = !expected;
      const child = { sessionKey: "agent:main:subagent:child", sessionId: "child-session" };
      if (handoff) {
        await replaceSessionEntry(
          { ...sessionTarget, sessionKey: child.sessionKey },
          {
            sessionId: child.sessionId,
            updatedAt: Date.now(),
            spawnedBy: input.sessionKey,
            spawnDepth: 1,
            subagentRole: "orchestrator",
            subagentControlScope: "children",
            inheritedToolPolicyVersion: 1,
            inheritedToolAllow: ["read"],
          },
        );
      }
      let inference: unknown;
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(async (launch) => {
        // The worker asks the Gateway to run its model call for this admitted turn.
        const identity = createWorkerConnectionIdentity(launch.turnClaim, {
          protocolFeatures: ["worker-inference-v1"],
          credentialExpiresAtMs: Date.now() + 60_000,
        });
        transport.requests.length = 0;
        inference = await executeWorkerInference({
          identity,
          request: {
            runEpoch: identity.ownerEpoch,
            sessionId: SESSION_ID,
            runId: launch.plan.assignment.runId,
            turnId: "turn-web-search",
            modelRef: { provider: "openai", model: "gpt-5.6-luna" },
            context: {
              systemPrompt: "Worker system prompt",
              messages: [{ role: "user", content: "Search the web", timestamp: 10 }],
              tools: [],
            },
            options: {},
          },
          signal: new AbortController().signal,
          emit: () => {},
          isCurrent: () => true,
          sessionTarget: { ...sessionTarget, sessionId: SESSION_ID },
        });
        throw new WorkerRunnerCapacityError();
      });
      const provider = createWorkerSessionTurnPlacementProvider({
        placements,
        environments: {
          ...unusedEnvironments(),
          get: () => environment,
          acquireTurnCredential: async () => credential(),
          startTunnel: async () =>
            createWorkerTurnTunnel({
              runWorkspaceCommand: vi.fn(),
              syncWorkspace: vi.fn(),
              reconcileWorkspace: vi.fn(reconcileUnchangedLocalWorkspace),
              stop: vi.fn(),
              launchTurn,
            }),
        },
      });
      try {
        await expect(
          provider.executeTurn(
            { ...sessionTarget, runId: input.runId },
            {
              ...input,
              ...(handoff && {
                inputProvenance: {
                  kind: "inter_session",
                  sourceTool: "subagent_announce",
                  sourceSessionKey: child.sessionKey,
                },
                trustedInternalHandoff: {
                  kind: "subagent-completion",
                  sourceSessionKey: child.sessionKey,
                  sourceSessionId: child.sessionId,
                  targetSessionKey: input.sessionKey,
                  targetSessionId: input.sessionId,
                  provider: input.provider,
                  model: input.model,
                },
              }),
              config: {
                ...input.config,
                tools: { profile: "full", web: { search: { enabled: true, provider: "openai" } } },
                session: { store: sessionTarget.storePath },
              },
            },
            vi.fn(),
          ),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
      } finally {
        input.preparedRunAdmission.close();
      }
      expect(inference).toMatchObject({ type: "done" });
      expect(hostedWebSearchRequested(transport.requests.at(-1))).toBe(expected);
    },
  );
});
