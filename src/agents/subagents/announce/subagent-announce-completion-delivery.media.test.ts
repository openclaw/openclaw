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

afterEach(() => setSubagentAnnounceDeliveryDepsForTest());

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
