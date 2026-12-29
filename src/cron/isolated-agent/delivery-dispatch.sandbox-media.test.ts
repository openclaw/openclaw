import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  installQueueTestPlugin,
  useOutboundRuntime,
} from "../../infra/outbound/deliver.custody.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeBaseParams } from "./delivery-dispatch.test-fixtures.js";

const sandbox = vi.hoisted(() => ({
  root: undefined as string | undefined,
  sessionKeys: [] as (string | undefined)[],
}));

// mock-isolation: Docker provisioning is external; path mapping, media reads and queue staging stay real.
vi.mock("../../agents/sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../../agents/sandbox/context.js")>(
    "../../agents/sandbox/context.js",
  )),
  ensureSandboxWorkspaceForSession: async (params: { sessionKey?: string }) => {
    sandbox.sessionKeys.push(params.sessionKey);
    return sandbox.root
      ? { workspaceDir: sandbox.root, containerWorkdir: "/workspace", workspaceAccess: "none" }
      : null;
  },
}));

useOutboundRuntime();

it.each(["/workspace/clawron-delivery-test.md", "clawron-delivery-test.md"])(
  "announces a file the isolated run wrote in its sandbox (%s)",
  async (mediaPath) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      installQueueTestPlugin();
      const workspaceDir = state.path("agent-workspace");
      sandbox.root = state.statePath("sandboxes", "workspace-cron-run");
      sandbox.sessionKeys = [];
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(sandbox.root, { recursive: true });
      await fs.writeFile(
        path.join(sandbox.root, "clawron-delivery-test.md"),
        "Sandbox attachment test successful\n",
      );
      const send = vi.fn(async (_to: string, text: string, _options?: { mediaUrl?: string }) => ({
        messageId: text || "media",
      }));
      const params = makeBaseParams({ runSessionKey: "agent:main:cron:test-job:run:sandboxed" });
      params.cfgWithAgentDefaults = {
        agents: {
          defaults: {
            workspace: workspaceDir,
            sandbox: { mode: "all", scope: "session", workspaceAccess: "none" },
          },
        },
        gateway: { controlUi: { enabled: false } },
      };
      params.workspaceDir = workspaceDir;
      params.deps = { matrix: send };
      params.job = { ...params.job, delivery: { mode: "announce", channel: "matrix", to: "!r" } };
      params.resolvedDelivery = { ok: true, mode: "explicit", channel: "matrix", to: "!r" };
      params.deliveryPayloads = [{ text: `Sandbox delivery test\nMEDIA:${mediaPath}` }];
      params.synthesizedText = undefined;
      params.summary = params.outputText = "Sandbox delivery test";

      const result = await dispatchCronDelivery(params);

      expect(result.deliveryError).toBeUndefined();
      expect(result.deliveryState.status).toBe("delivered");
      expect(send.mock.calls.map(([, text]) => text).join("\n")).toContain("Sandbox delivery test");
      expect(sandbox.sessionKeys).toContain("agent:main:cron:test-job:run:sandboxed");
      const mediaUrl = send.mock.calls.map((call) => call[2]?.mediaUrl).find(Boolean);
      expect(mediaUrl).toBeDefined();
      await expect(fs.readFile(mediaUrl!, "utf8")).resolves.toBe(
        "Sandbox attachment test successful\n",
      );
    });
  },
);
