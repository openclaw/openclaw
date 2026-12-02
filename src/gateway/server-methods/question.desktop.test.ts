import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createHostDesktopService } from "../desktop/host-source.js";
import { NODE_DESKTOP_SERVICE_CONTEXT } from "../desktop/node-source-context.js";
import { createNodeDesktopService } from "../desktop/node-source.js";
import { createNodeDesktopStreamBroker } from "../desktop/node-stream-broker.js";
import { createDesktopSessionRegistry } from "../desktop/session-registry.js";
import { NodeRegistry } from "../node-registry.js";
import { createWorkerInferenceServiceStub } from "../worker-environments/inference-control.test-helpers.js";
import { createWorkerSupervisorNodeClient } from "./nodes.runner-inventory.test-support.js";
import {
  adminRequestClient,
  broadcast,
  callQuestionRpc,
  installQuestionTestHooks,
  manager,
  requestParams,
} from "./question.test-support.js";

installQuestionTestHooks();

const desktop = { source: { kind: "environment" as const, environmentId: "worker:manual-step" } };
const question = {
  questionId: "required_action",
  header: "Manual step",
  question: "Complete the visible manual step.",
  desktop,
  options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
  isOther: false,
};

it.each([true, false])(
  "publishes only a desktop owned by the admitted task (matching=%s)",
  async (matching) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      setRuntimeConfigSnapshot({});
      const attachment = {
        agentId: requestParams.agentId,
        sessionKey: requestParams.sessionKey,
        sessionId: "manual-task",
        environmentId: matching ? desktop.source.environmentId : "worker:unrelated",
        ownerEpoch: 1,
        generation: 1,
      };
      await upsertSessionEntryCore(
        { agentId: requestParams.agentId, sessionKey: requestParams.sessionKey },
        { sessionId: attachment.sessionId, updatedAt: 1_000 },
      );
      const service = {
        ...createWorkerInferenceServiceStub(),
        findSessionAttachment: () => attachment,
        assertSessionAttachment: () => {},
        get: (environmentId: string) => ({
          environmentId,
          providerId: "synthetic",
          profileId: "desktop",
          leaseId: "lease-manual",
          resourceReceipt: null,
          sharedHost: false,
          state: "attached" as const,
          ownerEpoch: 1,
          createdAtMs: 1,
          idleSinceAtMs: null,
          destroyRequestedAtMs: null,
          attachedSessionIds: [attachment.sessionId],
          desktopAvailable: true,
          desktopApps: [],
          tunnelStatus: "connected" as const,
        }),
      };
      const result = await callQuestionRpc(
        "question.request",
        {
          ...requestParams,
          id: "desktop-human-step",
          sessionKey: "agent:main:spoofed",
          questions: [question],
        },
        { client: adminRequestClient, context: { workerEnvironmentService: service } },
      );
      expect(result[0], JSON.stringify(result[2])).toBe(matching);
      if (matching) {
        expect(manager.get("desktop-human-step")).toMatchObject({
          id: "desktop-human-step",
          sessionKey: requestParams.sessionKey,
          runId: requestParams.runId,
          status: "pending",
          questions: [question],
        });
        expect(broadcast).toHaveBeenCalledWith(
          "question.requested",
          expect.objectContaining({ id: "desktop-human-step", questions: [question] }),
          expect.anything(),
        );
      } else {
        expect(result[2]).toMatchObject({ code: "INVALID_REQUEST" });
        expect(manager.get("desktop-human-step")).toBeNull();
        expect(broadcast).not.toHaveBeenCalled();
      }
    });
  },
);

it("refuses unbound clients and ordinary question cards for desktop handoffs", async () => {
  for (const input of [question, { ...question, questionId: "decision", isOther: true }]) {
    const result = await callQuestionRpc("question.request", {
      ...requestParams,
      questions: [input],
    });
    expect(result[0]).toBe(false);
    expect(result[2]).toMatchObject({ code: "INVALID_REQUEST" });
    expect(broadcast).not.toHaveBeenCalled();
  }
});

const ordinaryDesktopCases = [
  { name: "enabled host", source: { kind: "host" }, hostEnabled: true, expected: true },
  { name: "disabled host", source: { kind: "host" }, hostEnabled: false, expected: false },
  {
    name: "paired allowed node",
    source: { kind: "node", nodeId: "node-1" },
    hostEnabled: true,
    expected: true,
  },
  {
    name: "missing node",
    source: { kind: "node", nodeId: "missing-node" },
    hostEnabled: true,
    expected: false,
  },
  {
    name: "unpaired node",
    source: { kind: "node", nodeId: "node-1" },
    hostEnabled: true,
    unpaired: true,
    expected: false,
  },
  {
    name: "denied node",
    source: { kind: "node", nodeId: "node-1" },
    hostEnabled: true,
    denied: true,
    expected: false,
  },
] as const;

it.each(ordinaryDesktopCases)(
  "admits only the selected available source ($name)",
  async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg: OpenClawConfig = {
        desktop: { host: { enabled: scenario.hostEnabled } },
        ...("denied" in scenario
          ? { gateway: { nodes: { commands: { deny: [NODE_DESKTOP_STREAM_COMMAND] } } } }
          : {}),
      };
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: requestParams.agentId, sessionKey: requestParams.sessionKey },
        { sessionId: "ordinary-desktop-task", updatedAt: 1_000 },
      );
      const desktopRegistry = createDesktopSessionRegistry();
      const hostService = createHostDesktopService({
        getConfig: () => cfg.desktop?.host,
        registry: desktopRegistry,
      });
      const nodeRegistry = new NodeRegistry();
      const client = createWorkerSupervisorNodeClient("desktop-node-connection");
      client.connect.commands = [NODE_DESKTOP_STREAM_COMMAND];
      client.connect.client.deviceFamily = "Linux";
      nodeRegistry.register(client, {
        pairingIdentity: "synthetic-identity",
        ...("unpaired" in scenario ? {} : { pairingGeneration: "synthetic-generation" }),
      });
      const nodeService = createNodeDesktopService({
        getConfig: () => cfg,
        nodeRegistry,
        desktopRegistry,
        streamBroker: createNodeDesktopStreamBroker(),
      });
      const hostObserve = vi.spyOn(hostService, "observe");
      const nodeObserve = vi.spyOn(nodeService, "observe");
      const findAttachment = vi.fn();
      const exactQuestion = { ...question, desktop: { source: scenario.source } };
      const context = {
        hostDesktopService: hostService,
        [NODE_DESKTOP_SERVICE_CONTEXT]: nodeService,
        workerEnvironmentService: {
          ...createWorkerInferenceServiceStub(),
          findSessionAttachment: findAttachment,
        },
      };
      try {
        const result = await callQuestionRpc(
          "question.request",
          {
            ...requestParams,
            id: "ordinary-desktop-human-step",
            questions: [exactQuestion],
          },
          { client: adminRequestClient, context, cfg },
        );
        expect(result[0], JSON.stringify(result[2])).toBe(scenario.expected);
        if (scenario.expected) {
          expect(manager.get("ordinary-desktop-human-step")).toMatchObject({
            sessionKey: requestParams.sessionKey,
            runId: requestParams.runId,
            status: "pending",
            questions: [exactQuestion],
          });
          expect(broadcast).toHaveBeenCalledWith(
            "question.requested",
            expect.objectContaining({ questions: [exactQuestion] }),
            expect.anything(),
          );
        } else {
          expect(result[2]).toMatchObject({
            code: "INVALID_REQUEST",
            message: expect.stringContaining(
              scenario.source.kind === "host"
                ? "Gateway host desktop is disabled"
                : "Node desktop is unavailable",
            ),
          });
          expect(manager.get("ordinary-desktop-human-step")).toBeNull();
          expect(broadcast).not.toHaveBeenCalled();
        }
        expect(findAttachment).not.toHaveBeenCalled();
        expect(hostObserve).not.toHaveBeenCalled();
        expect(nodeObserve).not.toHaveBeenCalled();
      } finally {
        await desktopRegistry.stopAll();
        nodeRegistry.unregister(client.connId);
      }
    });
  },
);
