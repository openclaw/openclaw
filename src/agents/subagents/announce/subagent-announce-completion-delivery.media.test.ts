import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { taskCompletionEvents } from "../../subagent-test-fixtures.test-helpers.js";
import { deliverCompletionDirect } from "./subagent-announce-completion-delivery.js";
import {
  setSubagentAnnounceDeliveryDepsForTest,
  type SubagentAnnounceDeliveryTestDeps,
} from "./subagent-announce-overrides.test-support.js";

afterEach(() => {
  setSubagentAnnounceDeliveryDepsForTest();
  vi.restoreAllMocks();
});

it("prepares requester and child fallback media under their producing sandbox", async () => {
  const state = await createOpenClawTestState({ layout: "state-only" });
  try {
    const childWorkspace = state.path("child-workspace");
    await fs.mkdir(childWorkspace);
    const hostFile = path.join(state.workspaceDir, "private.txt");
    const childFile = path.join(childWorkspace, "result.txt");
    await fs.writeFile(hostFile, "host-only bytes");
    await fs.writeFile(childFile, "child-owned bytes");
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          sandbox: {
            mode: "non-main",
            workspaceAccess: "none",
            workspaceRoot: state.path("sandboxes"),
          },
        },
        entries: { worker: { workspace: childWorkspace } },
      },
    };
    const sendMessage = vi.fn<SubagentAnnounceDeliveryTestDeps["sendMessage"]>(async () => ({
      channel: "discord",
      to: "dm:guest",
      via: "direct",
      mediaUrl: null,
    }));
    setSubagentAnnounceDeliveryDepsForTest({ sendMessage });
    const childSessionKey = "agent:worker:subagent:completion";
    const params = {
      cfg,
      requesterSessionKey: "agent:main:main",
      requesterAgentId: "main",
      runtimePolicySessionKey: "agent:main:discord:default:direct:guest",
      sourceSessionKey: childSessionKey,
      sourceAgentId: "worker",
      directIdempotencyKey: "completion-media",
      deliveryTarget: { deliver: true, channel: "discord", to: "dm:guest" },
    };
    await deliverCompletionDirect({
      ...params,
      agentResult: { payloads: [{ text: `Result\nMEDIA:${hostFile}` }] },
    });
    await deliverCompletionDirect({
      ...params,
      internalEvents: taskCompletionEvents({
        childSessionKey,
        result: `Result\nMEDIA:${hostFile}`,
      }),
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    for (const [sent] of sendMessage.mock.calls) {
      expect(sent.mediaUrls ?? []).toEqual([]);
      expect(sent.content).toContain("Delivery failed");
    }

    cfg.agents!.entries!.worker!.sandbox = { mode: "off" };
    await deliverCompletionDirect({
      ...params,
      internalEvents: taskCompletionEvents({
        childSessionKey,
        result: `Result\nMEDIA:${childFile}`,
      }),
    });
    const media = sendMessage.mock.calls[2]?.[0].mediaUrls?.[0];
    assert(media);
    expect(await fs.readFile(media, "utf8")).toBe("child-owned bytes");
  } finally {
    await state.cleanup();
  }
});

it.each(["canceled", "retired", "cancel-during-preparation", "allowed"] as const)(
  "keeps %s fallback media within the completion lifetime",
  async (scenario) => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const source = path.join(state.workspaceDir, "completion.txt");
      await fs.writeFile(source, "completion-owned bytes");
      const sourcePath = await fs.realpath(source);
      const laterSource = path.join(state.workspaceDir, "later.txt");
      await fs.writeFile(laterSource, "later completion bytes");
      const laterSourcePath = await fs.realpath(laterSource);
      const outbound = state.statePath("media", "outbound");
      await fs.mkdir(outbound, { recursive: true });
      const controller = new AbortController();
      if (scenario === "canceled") {
        controller.abort();
      }
      let sourceOpens = 0;
      const open = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === sourcePath || args[0] === laterSourcePath) {
          sourceOpens++;
        }
        if (args[0] === laterSourcePath && scenario === "cancel-during-preparation") {
          controller.abort();
        }
        return handle;
      });
      const sendMessage = vi.fn<SubagentAnnounceDeliveryTestDeps["sendMessage"]>(async () => ({
        channel: "discord",
        to: "dm:guest",
        via: "direct",
        mediaUrl: null,
      }));
      setSubagentAnnounceDeliveryDepsForTest({ sendMessage });
      const result = await deliverCompletionDirect({
        cfg: { agents: { defaults: { workspace: state.workspaceDir, sandbox: { mode: "off" } } } },
        requesterSessionKey: "agent:main:main",
        requesterAgentId: "main",
        runtimePolicySessionKey: "agent:main:discord:default:direct:guest",
        directIdempotencyKey: "completion-lifetime",
        deliveryTarget: { deliver: true, channel: "discord", to: "dm:guest" },
        agentResult: {
          payloads: [{ text: `Result\nMEDIA:${source}\nMEDIA:${laterSource}` }],
        },
        signal: controller.signal,
        isSourceSessionEffectsAllowed: () => scenario !== "retired",
      });
      if (scenario === "allowed") {
        expect(result).toEqual({ delivered: true, path: "direct" });
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const sent = sendMessage.mock.calls[0]?.[0];
        expect(sent?.idempotencyKey).toBe("completion-lifetime:text-direct");
        const media = sent?.mediaUrls?.[0];
        assert(media);
        expect(await fs.readFile(media, "utf8")).toBe("completion-owned bytes");
        expect(sent?.mediaUrls).toHaveLength(2);
        expect(await fs.readFile(sent!.mediaUrls![1]!, "utf8")).toBe("later completion bytes");
        expect(sourceOpens).toBeGreaterThan(1);
      } else {
        expect(result).toEqual({
          delivered: false,
          path: "none",
          ...(scenario === "retired" ? { reason: "source_owner_changed" } : {}),
        });
        expect(sendMessage).not.toHaveBeenCalled();
        if (scenario === "cancel-during-preparation") {
          expect(sourceOpens).toBeGreaterThan(1);
        } else {
          expect(sourceOpens).toBe(0);
        }
        expect(await fs.readdir(outbound)).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
      await state.cleanup();
    }
  },
);
