import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { writeJsonFile } from "../../../test/helpers/temp-repo.js";
import { buildCliMcpGrantContext } from "../../agents/cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { resolveMcpLoopbackScopedTools } from "../mcp-http.runtime.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { handleDirectExternalChatSend } from "./chat-send-external-entry.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

it.for([
  { scope: "operator.admin", expected: "accepted" },
  { scope: "operator.write", expected: "not owner" },
])(
  "carries a Control UI chat.send to a Claude CLI plugin as $scope",
  async ({ scope, expected }, { signal }) => {
    await using fixture = await createFixture({ active: false });
    const identity = "browser-user@example.test";
    const profile = ensureProfileForEmail(identity);
    setClientProfile(fixture.client, profile);
    fixture.client.authenticatedUserId = identity;
    fixture.client.connect.scopes = ["operator.read", scope];
    fixture.client.internal = {
      authenticatedOperator: true,
      authenticatedControlUi: true,
    };
    const ack = await fixture.send(
      undefined,
      undefined,
      fixture.params,
      handleDirectExternalChatSend,
    );
    expect(ack.mock.calls[0]?.[0]).toBe(true);
    const recorder = await withinTest(fixture.dispatchedRecorder, signal);
    const { ctx } = dispatchInboundMessageMock.mock.calls[0]![0];
    assert(ctx.TurnGrant);
    expect(ctx.InputProvenance).toBeUndefined();

    const workspaceDir = path.dirname(fixture.scope.storePath);
    const plugin = "direct-request";
    const dir = path.join(workspaceDir, plugin);
    writeJsonFile(path.join(dir, "openclaw.plugin.json"), {
      id: plugin,
      configSchema: { type: "object" },
      contracts: { tools: ["direct_request"] },
    });
    const entry = path.join(dir, "index.cjs");
    await fs.writeFile(
      entry,
      `module.exports = { id: "direct-request", register(api) {
        api.registerTool(ctx => ({ name: "direct_request", label: "Probe", description: "Probe",
          parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{
            type: "text", text: !ctx.senderIsOwner ? "not owner" : ctx.inputProvenance?.kind === "external_user"
              ? "accepted" : ctx.inputProvenance?.kind ?? "unknown"
          }], details: { requesterProfile: ctx.requesterProfile } }) }), { name: "direct_request" });
      } };`,
    );
    const cfg = {
      ...fixture.context.getRuntimeConfig(),
      plugins: {
        allow: [plugin],
        load: { paths: [entry] },
        entries: { [plugin]: { enabled: true } },
      },
      tools: { allow: ["direct_request"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const run: RunCliAgentParams = {
      sessionKey: fixture.scope.sessionKey,
      sessionId: fixture.scope.sessionId,
      sessionFile: "unused",
      runId: fixture.params.idempotencyKey,
      workspaceDir,
      provider: "claude-cli",
      prompt: fixture.params.message,
      timeoutMs: 1000,
      trigger: "user",
      senderIsOwner: ctx.TurnGrant.owner,
      inputProvenance: ctx.InputProvenance,
      userTurnTranscriptRecorder: recorder,
      requesterProfileId: profile.id,
    };
    const grantFor = (overrides?: Partial<RunCliAgentParams>) =>
      buildCliMcpGrantContext({
        run: { ...run, ...overrides },
        config: cfg,
        requireExplicitMessageTarget: false,
        agentId: fixture.scope.agentId,
        modelProvider: "claude-cli",
        modelId: "synthetic",
      });
    const verdict = async (overrides?: Partial<RunCliAgentParams>) => {
      const grant = grantFor(overrides);
      expect(grant.inputProvenance).toBeUndefined();
      const { tools } = await resolveMcpLoopbackScopedTools({
        cfg,
        context: { ...grant, toolsAllow: ["direct_request"] },
      });
      const probe = tools.find((tool) => tool.name === "direct_request");
      assert(probe, "both clients must reach the plugin factory");
      return await probe.execute("probe", {});
    };
    expect(await verdict()).toMatchObject({
      content: [{ type: "text", text: expected }],
      details: { requesterProfile: { id: profile.id } },
    });
    if (scope === "operator.admin") {
      for (const [overrides, text] of [
        [{ inputProvenance: { kind: "external_user" } }, "accepted"],
        [
          { inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" } },
          "inter_session",
        ],
        [{ userTurnTranscriptRecorder: undefined }, "unknown"],
        [{ promptOrigin: "host" }, "unknown"],
        [{ trigger: "event" }, "unknown"],
      ] as const) {
        expect(await verdict(overrides)).toMatchObject({
          content: [{ type: "text", text }],
          details: { requesterProfile: text === "inter_session" ? undefined : { id: profile.id } },
        });
      }
    }
  },
);
