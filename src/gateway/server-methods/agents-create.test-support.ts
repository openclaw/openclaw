import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { RuntimeConfigWriteApplicationStatus } from "../../config/runtime-write-application.js";
import { getActiveGatewayRootWorkCount } from "../../process/gateway-work-admission.js";
import { runWithGatewayRootWorkAdmissionForTest } from "../../process/gateway-work-admission.test-helpers.js";
import * as utils from "../../utils.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { sessionMutationForbiddenError } from "../session-mutation-authorization-error.js";
import {
  agentConfig,
  expectRespondErrorContaining,
  expectRespondOk,
  getAgentList,
} from "./agents-mutate.test-support.js";
import {
  bindGatewayRequestHandlerMutationAuthority,
  bindInProcessRequestMutationAuthority,
  readGatewayRequestMutationAuthority,
} from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";

type AgentCreateMocks = {
  loadConfigReturn: Record<string, unknown>;
  captureDeletedAgentDatabaseFences: Mock<() => [string, string][]>;
  reviveAgentDatabases: Mock<(agentIds: readonly string[]) => Promise<void>>;
  prepareGatewayOperatorRunAuthority: Mock;
  configApplicationStatus: Mock<() => RuntimeConfigWriteApplicationStatus>;
  prepareAgentOnboarding: Mock;
  completeAgentOnboarding: Mock;
  startAgentOnboardingConversation: Mock;
  writeConfigFile: Mock<(nextConfig?: unknown, writeOptions?: unknown) => Promise<void>>;
  ensureAgentWorkspace: Mock<
    (params?: { dir?: string }) => Promise<{ dir: string; identityPathCreated: boolean }>
  >;
  resolveAgentWorkspaceDir: Mock<(config?: unknown, agentId?: string) => string>;
  rootWrite: Mock<(params?: unknown) => Promise<void>>;
  logGatewayWarn: Mock;
};

type AgentCreateHarness = {
  mocks: AgentCreateMocks;
  call: (method: "agents.create", params: Record<string, unknown>) => Promise<Mock>;
  createContext: () => unknown;
  agentsHandlers: GatewayRequestHandlers;
};

export function registerAgentCreateTests({
  mocks,
  call,
  createContext,
  agentsHandlers,
}: AgentCreateHarness): void {
  describe("agents.create", () => {
    beforeEach(() => {
      mocks.captureDeletedAgentDatabaseFences.mockReturnValue([]);
      mocks.reviveAgentDatabases.mockReset().mockResolvedValue(undefined);
      mocks.prepareGatewayOperatorRunAuthority.mockReset();
      mocks.loadConfigReturn = agentConfig({ main: {} });
    });

    const create = (params: Record<string, unknown>) => call("agents.create", params);
    it.each(["inherit-main", "restricted"])(
      "checks synthetic caller selecting %s",
      async (accessPreset) => {
        const respond = vi.fn();
        await agentsHandlers["agents.create"]!({
          params: { name: "Scout", accessPreset },
          client: { internal: { syntheticClient: true } } as never,
          context: createContext() as never,
          req: { type: "req", id: "preset", method: "agents.create" },
          respond,
          isWebchatConnect: () => false,
        });
        if (accessPreset === "restricted") {
          expectRespondOk(respond, { ok: true });
          expect(mocks.loadConfigReturn).toMatchObject({
            agents: { entries: { scout: { tools: { profile: "minimal", alsoAllow: [] } } } },
          });
          return;
        }
        expectRespondErrorContaining(respond, "inherit-main");
        expect(respond.mock.calls[0]?.[2]?.code).toBe("INVALID_REQUEST");
        expect(mocks.writeConfigFile).not.toHaveBeenCalled();
      },
    );
    it("checks the bound in-process inheritance authority again after onboarding awaits", async () => {
      let current = true;
      const context = createContext() as never;
      const guard = captureGatewayDeviceRevocation(context, {}, () => current);
      try {
        const params = { name: "Scout", accessPreset: "inherit-main", onboarding: true };
        const request = bindInProcessRequestMutationAuthority(
          {
            req: { type: "req", id: "inherit", method: "agents.create", params },
            client: { connect: { role: "operator", scopes: ["operator.admin"] } } as never,
            context,
            respond: vi.fn(),
            isWebchatConnect: () => false,
            hasCurrentClientAuthority: guard.isCurrent,
          },
          vi.fn(),
          undefined,
        );
        const handler = bindGatewayRequestHandlerMutationAuthority(
          request,
          { ...request, params },
          undefined,
        );
        mocks.prepareGatewayOperatorRunAuthority.mockResolvedValueOnce({
          authority: { scopes: ["operator.admin"] },
          release: vi.fn(),
        });
        mocks.prepareAgentOnboarding.mockImplementationOnce(async () => {
          const { assertCurrent } = readGatewayRequestMutationAuthority(handler);
          assertCurrent();
          await Promise.resolve();
          current = false;
          return {
            expectedConfigHash: "test-hash",
            assertCurrent,
            assertAuthorityCurrent: assertCurrent,
          };
        });
        await agentsHandlers["agents.create"]!(handler);
        expect(mocks.prepareAgentOnboarding).toHaveBeenCalledOnce();
        expectRespondErrorContaining(request.respond, "inherit-main");
        expect(mocks.writeConfigFile).not.toHaveBeenCalled();
      } finally {
        guard.release();
      }
    });
    it.each(["admit", "deferred", "missing", "bare", "non-admin", "revoked", "stale"] as const)(
      "checks direct operator inheritance: %s",
      async (scenario) => {
        let current = true;
        const client = {
          connId: "direct",
          connect: { role: "operator", scopes: ["operator.admin"] },
          internal: { authenticatedOperator: true },
        };
        const deferred = scenario === "deferred";
        const hasSource = scenario !== "missing" && scenario !== "bare";
        const context = createContext() as never;
        if (deferred) {
          Object.assign(context, { getRuntimeConfig: () => agentConfig({ other: {} }) });
          mocks.configApplicationStatus.mockReturnValue({
            status: "deferred",
            reason: "Reload off",
            appliesWhen: "Restart",
          });
        }
        const guard = captureGatewayDeviceRevocation(context, {}, () => current);
        const release = vi.fn();
        if (scenario !== "missing") {
          mocks.prepareGatewayOperatorRunAuthority.mockResolvedValueOnce({
            authority: { scopes: [scenario === "non-admin" ? "operator.write" : "operator.admin"] },
            release,
          });
        }
        const respond = vi.fn();
        const source = {
          profile: "full",
          exec: { mode: "full" },
        };
        mocks.loadConfigReturn = { agents: { entries: { main: { tools: source } } } };
        if (scenario === "revoked") {
          mocks.prepareAgentOnboarding.mockImplementationOnce(async () => {
            current = false;
            return {
              expectedConfigHash: "test-hash",
              assertCurrent: vi.fn(),
              assertAuthorityCurrent: vi.fn(),
            };
          });
        }
        try {
          await agentsHandlers["agents.create"]!({
            params: {
              name: "Scout",
              accessPreset: "inherit-main",
              onboarding: scenario !== "admit" && !deferred,
            },
            client: client as never,
            context,
            respond,
            req: { type: "req", id: "preset", method: "agents.create" },
            isWebchatConnect: () => false,
            ...(scenario === "stale"
              ? {
                  sessionMutationCommitGuard: () => {
                    throw sessionMutationForbiddenError("stale operator grant");
                  },
                }
              : {}),
            ...(hasSource ? { hasCurrentClientAuthority: guard.isCurrent } : {}),
          });
          if (scenario === "admit" || deferred) {
            if (deferred) {
              expectRespondErrorContaining(respond, "saved but deferred");
            } else {
              expectRespondOk(respond, { ok: true });
            }
            expect(mocks.loadConfigReturn).toMatchObject({
              agents: { entries: { scout: { tools: source } } },
            });
          } else {
            expectRespondErrorContaining(
              respond,
              scenario === "stale" ? "stale operator grant" : "inherit-main",
            );
            expect(respond.mock.calls[0]?.[2]?.code).toBe(
              scenario === "stale" ? "FORBIDDEN" : "INVALID_REQUEST",
            );
            expect(mocks.writeConfigFile).not.toHaveBeenCalled();
            if (!hasSource || scenario === "non-admin" || scenario === "stale") {
              expect(mocks.prepareAgentOnboarding).not.toHaveBeenCalled();
            }
          }
          if (scenario !== "missing") {
            expect(release).toHaveBeenCalledOnce();
          }
        } finally {
          guard.release();
        }
      },
    );
    const previewRequest = { agentId: "bot-stable", name: "Preview Agent", onboarding: true };
    const completedOnboarding = { status: "completed", sessionKey: "agent:bot-stable:home" };
    const previewResult = {
      ok: true,
      agentId: "bot-stable",
      name: "Preview Agent",
      workspace: "/resolved/workspace/bot-stable",
      agentDir: "/agents/test-agent",
      onboarding: { status: "completed", sessionKey: "agent:bot-stable:home" },
    };
    const preparation = () => ({
      expectedConfigHash: "test-hash",
      assertAuthorityCurrent: vi.fn(),
      assertCurrent: vi.fn(),
    });
    function holdOnboarding() {
      const started = createDeferred<unknown>();
      const onboarding = createDeferred();
      mocks.prepareAgentOnboarding.mockResolvedValueOnce(preparation());
      mocks.completeAgentOnboarding.mockResolvedValueOnce(completedOnboarding);
      mocks.startAgentOnboardingConversation.mockImplementationOnce(async (options: unknown) => {
        started.resolve(options);
        await onboarding.promise;
      });
      return { started: started.promise, releaseOnboarding: onboarding.resolve };
    }
    it.each(["failed", "restart-pending", "unclaimed"] as const)(
      "retains the committed agent when onboarding config application is %s",
      async (status) => {
        mocks.loadConfigReturn.session = { mainKey: "home" };
        mocks.configApplicationStatus.mockReturnValue(status);
        mocks.prepareAgentOnboarding.mockResolvedValueOnce(preparation());

        const respond = await create({
          agentId: "bot-stable",
          name: "New agent",
          onboarding: true,
        });

        expectRespondOk(respond, {
          ok: true,
          agentId: "bot-stable",
          name: "New agent",
          workspace: "/resolved/workspace/bot-stable",
          agentDir: "/agents/test-agent",
          onboarding: {
            status: "error",
            sessionKey: "agent:bot-stable:home",
            error: expect.stringContaining(`not confirmed (${status})`),
          },
        });
        expect(respond).toHaveBeenCalledOnce();
        expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
        expect(mocks.loadConfigReturn).toMatchObject({
          agents: { entries: { "bot-stable": { name: "New agent" } } },
        });
        expect(mocks.completeAgentOnboarding).not.toHaveBeenCalled();
      },
    );
    it.each(["completed", "error"] as const)(
      "returns the created agent even when onboarding is $status",
      async (status) => {
        const onboarding =
          status === "completed"
            ? { status, sessionKey: "agent:test-agent:home" }
            : { status, sessionKey: "agent:test-agent:home", error: "inference unavailable" };
        mocks.prepareAgentOnboarding.mockImplementation(async () => {
          expect(mocks.writeConfigFile).not.toHaveBeenCalled();
          return preparation();
        });
        mocks.completeAgentOnboarding.mockImplementation(async (_options, agentId) => {
          expect(agentId).toBe("test-agent");
          expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
          return onboarding;
        });
        expectRespondOk(await create({ name: "Test Agent", onboarding: true }), {
          ok: true,
          agentId: "test-agent",
          onboarding,
        });
        expect(mocks.completeAgentOnboarding).toHaveBeenCalledOnce();
      },
    );
    it("retains the create request's Gateway work while onboarding starts after its receipt", async () => {
      const { started, releaseOnboarding } = holdOnboarding();
      await runWithGatewayRootWorkAdmissionForTest(async () => {
        expectRespondOk(await create(previewRequest), previewResult);
      });

      await started;
      expect(mocks.startAgentOnboardingConversation).toHaveBeenCalledOnce();
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      releaseOnboarding();
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    });
    it("preserves main's first-turn authority contract when no preset is supplied", async () => {
      const context = createContext() as never;
      const client = { connect: { role: "operator", scopes: ["operator.admin"] } } as never;
      const hasCurrentClientAuthority = vi.fn(() => true);
      const respond = vi.fn();
      mocks.prepareAgentOnboarding.mockResolvedValueOnce(preparation());
      mocks.completeAgentOnboarding.mockResolvedValueOnce(completedOnboarding);
      mocks.prepareGatewayOperatorRunAuthority.mockResolvedValueOnce(undefined);
      await agentsHandlers["agents.create"]!({
        params: previewRequest,
        client,
        context,
        respond,
        hasCurrentClientAuthority,
        req: { type: "req", id: "omitted", method: "agents.create" },
        isWebchatConnect: () => false,
      });
      expect(mocks.prepareGatewayOperatorRunAuthority).toHaveBeenCalledExactlyOnceWith({
        client,
        context,
        hasCurrentClientAuthority,
      });
      expectRespondOk(respond, {
        ...previewResult,
        onboarding: {
          ...completedOnboarding,
          status: "error",
          error: "Could not retain operator authority for the agent's first turn.",
        },
      });
      expect(mocks.startAgentOnboardingConversation).not.toHaveBeenCalled();
    });
    it.each([undefined, "restricted"])("retains the first-turn operator: %s", async (preset) => {
      const operatorAuthority = { assertCurrent: vi.fn(), retain: vi.fn(() => vi.fn()) };
      const releaseAuthority = vi.fn();
      const { started, releaseOnboarding } = holdOnboarding();
      const client = {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "control-ui" } },
        internal: { authenticatedOperator: true },
        authenticatedUserProfile: { profileId: "owner" },
      };
      const hasCurrentClientAuthority = vi.fn(() => true);
      mocks.prepareGatewayOperatorRunAuthority.mockImplementationOnce(async () => {
        expect(hasCurrentClientAuthority()).toBe(true);
        return { authority: operatorAuthority, release: releaseAuthority };
      });
      let response!: ReturnType<typeof vi.fn<(ok: boolean) => void>>;
      await runWithGatewayRootWorkAdmissionForTest(async () => {
        response = vi.fn((_ok: boolean) => {
          expect(mocks.prepareGatewayOperatorRunAuthority).toHaveBeenCalledOnce();
        });
        const handler = expectDefined(agentsHandlers["agents.create"], "agents.create handler");
        await handler({
          params: preset ? { ...previewRequest, accessPreset: preset } : previewRequest,
          respond: response,
          context: createContext() as never,
          req: { type: "req", id: "authority-test", method: "agents.create" },
          client: client as never,
          hasCurrentClientAuthority,
          isWebchatConnect: () => false,
        });
      });

      expectRespondOk(response, previewResult);
      expect(mocks.completeAgentOnboarding.mock.calls[0]?.[3]).toBe(
        preset ? operatorAuthority : undefined,
      );
      const receivedOptions = await started;
      expect(receivedOptions).toMatchObject({
        client: { internal: { operatorRunAuthority: operatorAuthority } },
      });
      expect(releaseAuthority).not.toHaveBeenCalled();
      releaseOnboarding();
      await vi.waitFor(() => expect(releaseAuthority).toHaveBeenCalledOnce());
    });
    it("does not create an agent or workspace when inference verification fails", async () => {
      mocks.prepareAgentOnboarding.mockRejectedValueOnce(new Error("Inference unavailable"));
      expectRespondErrorContaining(
        await create({ agentId: "bot-unavailable", name: "New agent", onboarding: true }),
        "Inference unavailable",
      );
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
      expect(mocks.ensureAgentWorkspace).not.toHaveBeenCalled();
      expect(mocks.completeAgentOnboarding).not.toHaveBeenCalled();
    });
    it("persists a display name independently of the stable internal agent id", async () => {
      const agentId = "bot-00000000-0000-4000-8000-000000000001";
      const respond = await create({ agentId, name: "New Bot", emoji: "🤖" });

      expectRespondOk(respond, { ok: true, agentId, name: "New Bot" });
      expect(mocks.loadConfigReturn).toMatchObject({
        agents: {
          entries: {
            [agentId]: { name: "New Bot", identity: { name: "New Bot", emoji: "🤖" } },
          },
        },
      });
      expect(getAgentList(mocks.loadConfigReturn).map((agent) => agent.id)).toEqual([
        "main",
        agentId,
      ]);
      expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
    });

    it("reports committed creation when deleted database reader revival fails", async () => {
      mocks.captureDeletedAgentDatabaseFences.mockReturnValue([
        ["/agents/test-agent/openclaw-agent.sqlite", "test-agent"],
      ]);
      mocks.reviveAgentDatabases.mockRejectedValueOnce(new Error("worker acknowledgement failed"));
      const respond = await create({ name: "Test Agent" });

      expectRespondOk(respond, { ok: true, agentId: "test-agent" });
      expect(mocks.loadConfigReturn).toMatchObject({
        agents: { entries: { "test-agent": { name: "Test Agent" } } },
      });
      expect(mocks.writeConfigFile).toHaveBeenCalledExactlyOnceWith(mocks.loadConfigReturn);
      expect(mocks.reviveAgentDatabases).toHaveBeenCalledExactlyOnceWith(["test-agent"]);
      expect(mocks.logGatewayWarn).toHaveBeenCalledExactlyOnceWith(
        "agent config committed; worker reader revival will reconcile at next task: worker acknowledgement failed",
      );
    });

    it("marks a file-valued workspace as refused before creation", async () => {
      using _ = vi.spyOn(utils, "resolveUserPath").mockImplementation((value) => value);
      const workspace = fileURLToPath(import.meta.url);
      const respond = await create({ name: "invalid-ws", workspace });
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringContaining(workspace),
          details: { mutationAccepted: false },
        }),
      );
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    });
    it("rejects invalid params (missing name)", async () => {
      const respond = await create({ workspace: "/tmp/ws" });
      expectRespondErrorContaining(respond, "invalid");
      const unknown = await create({ name: "Scout", accessPreset: "unknown" });
      expectRespondErrorContaining(unknown, "invalid");
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    });
  });
}
