import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { prepareCliReplyPayload } from "../../../auto-reply/reply/cli-reply-payload.js";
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

function captureDirectMessages() {
  const sendMessage = vi.fn<SubagentAnnounceDeliveryTestDeps["sendMessage"]>(async () => ({
    channel: "discord",
    to: "dm:guest",
    via: "direct",
    mediaUrl: null,
  }));
  setSubagentAnnounceDeliveryDepsForTest({ sendMessage });
  return sendMessage;
}

it("recovers direct completion files in order only for unquoted relative directives", async () => {
  const state = await createOpenClawTestState({ layout: "state-only" });
  try {
    const cover = Buffer.from("%PDF-1.4\n%cover\n%%EOF");
    const detail = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
    await fs.mkdir(path.join(state.workspaceDir, "art"));
    await fs.mkdir(path.join(state.workspaceDir, "other"));
    await fs.writeFile(path.join(state.workspaceDir, "art/cover"), cover);
    await fs.writeFile(path.join(state.workspaceDir, "other/detail.png"), detail);
    const sendMessage = captureDirectMessages();
    const source = "art/cover other/detail.png";
    const text = `Ready\nMEDIA:${source}`;
    const event = { childSessionKey: "agent:main:subagent:completion", result: text };
    const deliver = async (
      input: Pick<Parameters<typeof deliverCompletionDirect>[0], "agentResult" | "internalEvents">,
    ) => {
      sendMessage.mockClear();
      await deliverCompletionDirect({
        cfg: { agents: { defaults: { workspace: state.workspaceDir, sandbox: { mode: "off" } } } },
        requesterSessionKey: "agent:main:main",
        requesterAgentId: "main",
        directIdempotencyKey: "completion-split",
        deliveryTarget: { deliver: true, channel: "discord", to: "dm:guest" },
        ...input,
      });
      expect(sendMessage).toHaveBeenCalledOnce();
      const sent = sendMessage.mock.calls[0]?.[0];
      assert(sent);
      const files = await Promise.all((sent.mediaUrls ?? []).map((url) => fs.readFile(url)));
      return { content: sent.content, files };
    };
    for (const input of [
      { agentResult: { payloads: [{ text }] } },
      { agentResult: { payloads: [prepareCliReplyPayload(text)] } },
      { internalEvents: taskCompletionEvents(event) },
    ]) {
      const sent = await deliver(input);
      expect(sent.content).toBe("Ready");
      expect(sent.files).toEqual([cover, detail]);
    }
    for (const input of [
      { agentResult: { payloads: [{ text: `Ready\nMEDIA:"${source}"` }] } },
      { agentResult: { payloads: [{ text, mediaUrl: source }] } },
      { internalEvents: taskCompletionEvents({ ...event, mediaUrls: [source] }) },
    ]) {
      const sent = await deliver(input);
      expect(sent.files).toEqual([]);
      expect(sent.content).toContain("File not found");
    }
    const joined = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
    const captioned = "art/one.png and other/two.png";
    const reply = `Ready\nMEDIA:${captioned}`;
    await fs.mkdir(path.dirname(path.join(state.workspaceDir, captioned)));
    await fs.writeFile(path.join(state.workspaceDir, captioned), joined);
    const raw = { text: reply };
    expect(await deliver({ agentResult: { payloads: [raw] } })).toEqual({
      content: "Ready",
      files: [joined],
    });
    const first = createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 });
    await fs.writeFile(path.join(state.workspaceDir, "art/one.png"), first);
    await fs.writeFile(path.join(state.workspaceDir, "other/two.png"), detail);
    for (const input of [
      { agentResult: { payloads: [raw] } },
      { internalEvents: taskCompletionEvents({ ...event, result: reply }) },
    ]) {
      expect(await deliver(input)).toEqual({ content: "Ready\nand", files: [first, detail] });
    }
    for (const payload of [raw, prepareCliReplyPayload(reply)]) {
      const payloads = [{ text: "Intro" }, payload, { text: "Done", mediaUrl: "other/two.png" }];
      expect(await deliver({ agentResult: { payloads } })).toEqual({
        content: "Intro\n\nReady\nand\n\nDone",
        files: [first, detail],
      });
    }
    const named = { mediaUrl: captioned };
    const quoted = `MEDIA:"${captioned}"`;
    for (const { payloads, files } of [
      { payloads: [raw, named], files: [first, detail, joined] },
      { payloads: [named, raw], files: [joined, first, detail] },
      { payloads: [{ text: `${reply}\n${quoted}` }], files: [first, detail, joined] },
      { payloads: [{ text: `${quoted}\n${reply}` }], files: [joined, first, detail] },
    ]) {
      expect(await deliver({ agentResult: { payloads } })).toEqual({
        content: "Ready\nand",
        files,
      });
    }
    const explicitFiles = [{ mediaUrls: [source] }, { text: `MEDIA:"${source}"` }];
    const collisions = explicitFiles.flatMap((explicit) => [
      { payloads: [{ text }, explicit], expected: [cover, detail, joined] },
      { payloads: [explicit, { text }], expected: [joined, cover, detail] },
    ]);
    for (const { payloads } of collisions) {
      const sent = await deliver({ agentResult: { payloads } });
      expect(sent.files).toEqual([cover, detail]);
      expect(sent.content).toContain("detail.png: File not found");
    }
    await fs.mkdir(path.dirname(path.join(state.workspaceDir, source)));
    await fs.writeFile(path.join(state.workspaceDir, source), joined);
    for (const { payloads, expected } of collisions) {
      const sent = await deliver({ agentResult: { payloads } });
      expect(sent.files).toEqual(expected);
      expect(sent.content).toBe("Ready");
    }
    const prefix = "art/Quarterly Finance/cover.pdf";
    await fs.mkdir(path.dirname(path.join(state.workspaceDir, prefix)));
    await fs.writeFile(path.join(state.workspaceDir, prefix), cover);
    const list = `${prefix} other/detail.png`;
    const sent = await deliver({
      agentResult: {
        payloads: [prepareCliReplyPayload(`MEDIA:${list}`), { mediaUrls: [list] }],
      },
    });
    expect(sent.files).toEqual([cover, detail]);
    expect(sent.content).toContain("detail.png: File not found");
  } finally {
    await state.cleanup();
  }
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
    const sendMessage = captureDirectMessages();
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
      const sendMessage = captureDirectMessages();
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
