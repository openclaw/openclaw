import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolvePluginArtifactDeclaredSurface } from "../plugins/capability-artifact.js";
import { resolvePluginCapabilityConsent } from "../plugins/capability-consent.js";
import { computeDeclaredSurfaceHash } from "../plugins/declared-surface-hash.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import * as pluginLifecycleLease from "../plugins/plugin-lifecycle-lease.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { readObjectPath } from "../shared/dot-path.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { output, type InputItem } from "./server.plugin-reload-product-fixture.test-support.js";
import { startSetupProductGateway } from "./server.setup-config-application.product-host.test-support.js";
import { createSubagentModelConfig } from "./server.subagent-stop-settlement.product.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const PLUGIN = "setup-application-proof";
const TOOL = "setup_application_probe";
const HOLD = "SETUP-APPLICATION-HOLD-75d1";
const PROBE = "SETUP-APPLICATION-NEW-75d1";

it("distinguishes saved, accepted and active Setup writes on a managed Gateway", async ({
  signal,
}) => {
  const started = performance.now();
  const stage = (name: string) =>
    process.stderr.write(
      `SETUP_PRODUCT_STAGE ${name} ${Math.round(performance.now() - started)}ms\n`,
    );
  stage("fixture");
  const stateOptions = kernelGatewayTestStateOptions("setup-application");
  const replacement = randomUUID();
  const state = await createOpenClawTestState({
    ...stateOptions,
    env: { ...stateOptions.env, SETUP_INITIAL_AUTH: randomUUID(), SETUP_NEXT_AUTH: replacement },
  });
  const held = createDeferred();
  const release = createDeferred();
  const applied = createDeferred();
  const newValue = createDeferred<Record<string, unknown>>();
  let onCommit: ((hash: string) => void) | undefined;
  const failed = createDeferred<never>();
  void failed.promise.catch(() => {});
  let gateway: Awaited<ReturnType<typeof startSetupProductGateway>> | undefined;
  let model: Awaited<ReturnType<typeof startOpenAiResponsesModelServer>> | undefined;
  const activeValue = () => getRuntimeConfigSnapshot()?.plugins?.entries?.[PLUGIN]?.config?.value;
  const unwatch = sessionChanges.subscribe(() => {
    if (activeValue() === "new") {
      applied.resolve();
    }
  });
  const wait = <T>(promise: Promise<T>) =>
    withinTest(Promise.race([promise, failed.promise]), signal);
  try {
    const pluginRoot = state.path("external-plugin");
    await fs.mkdir(pluginRoot, { recursive: true });
    await fs.writeFile(
      path.join(pluginRoot, "package.json"),
      JSON.stringify({
        name: PLUGIN,
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      }),
    );
    await fs.writeFile(
      path.join(pluginRoot, "openclaw.plugin.json"),
      JSON.stringify({
        id: PLUGIN,
        contracts: { tools: [TOOL] },
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      }),
    );
    await fs.writeFile(
      path.join(pluginRoot, "index.cjs"),
      `
module.exports = { id: ${JSON.stringify(PLUGIN)}, register(api) {
  const value = api.pluginConfig.value;
  api.registerTool({ name: ${JSON.stringify(TOOL)}, label: "Setup application probe",
    description: "Return the configuration owned by this plugin instance",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: JSON.stringify({ value }) }] }; }
  });
} };`,
    );
    model = await startOpenAiResponsesModelServer({
      modelId: "setup-application-proof",
      bindError: "Cannot start the local model fixture",
      onRequest: async (request, response) => {
        try {
          const raw = await readRequestText(request);
          const body = JSON.parse(raw) as { input?: InputItem[] };
          const result = output(body, TOOL);
          if (raw.includes(HOLD) || raw.includes(PROBE)) {
            if (!result) {
              writeToolCall(response, TOOL, {});
              return;
            }
            if (raw.includes(HOLD)) {
              expect(isDeepStrictEqual(result, { value: "old" })).toBe(true);
              stage("model-tool-output-held");
              held.resolve();
              await release.promise;
            } else {
              newValue.resolve(result);
            }
          }
          writeOpenAiResponsesText(response, {
            text: "OK",
            messageId: randomUUID(),
            responseId: randomUUID(),
          });
        } catch (error) {
          failed.reject(error);
          response.destroy(error instanceof Error ? error : undefined);
        }
      },
    });
    const cfg = {
      ...createSubagentModelConfig(state.workspaceDir, {
        baseUrl: model.baseUrl + "/v1",
        modelId: "setup-application-proof",
        runtime: true,
      }),
      logging: {
        level: "debug" as const,
        consoleLevel: "silent" as const,
        file: state.path("gateway.log"),
      },
      skills: { load: { watch: false } },
      plugins: {
        enabled: true,
        allow: [PLUGIN],
        load: { paths: [pluginRoot] },
        slots: { memory: "none" },
        entries: { [PLUGIN]: { enabled: true, config: { value: "old" } } },
      },
      tools: { profile: "full" as const, codeMode: false, toolSearch: false },
      gateway: {
        auth: {
          mode: "token" as const,
          token: { source: "env" as const, provider: "default", id: "SETUP_INITIAL_AUTH" },
        },
        controlUi: { enabled: false, communityInvite: false },
      },
    };
    await state.writeConfig(cfg);
    await seedInstalledPluginIndex(
      { [PLUGIN]: { source: "path", sourcePath: pluginRoot, installPath: pluginRoot } },
      { env: process.env, config: cfg },
    );
    await resolvePluginCapabilityConsent({
      config: cfg,
      pluginId: PLUGIN,
      env: process.env,
      acknowledge: {
        reviewToken: computeDeclaredSurfaceHash(
          resolvePluginArtifactDeclaredSurface(pluginRoot, process.env, { config: cfg }),
        ),
      },
    });
    stage("gateway-start");
    gateway = await startSetupProductGateway(state.configPath, ({ event, payload }) => {
      if (event === "config.changed" && isRecord(payload) && typeof payload.hash === "string") {
        onCommit?.(payload.hash);
      }
    });
    stage("gateway-ready");
    const sessionId = randomUUID();
    const { client } = gateway;
    const chat = async (message: string) => {
      const { reply } = await wait(
        client.request<{ reply: string }>("openclaw.chat", { sessionId, message }),
      );
      return reply;
    };
    const saved = async (key: string) =>
      readObjectPath(JSON.parse(await fs.readFile(state.configPath, "utf8")), key.split("."));
    const revision = async () => {
      const current = await wait(
        client.request<{
          hash: string;
          configRevisionHash: string | null;
          appliedConfigHash: string | null;
          applyFailed?: boolean;
        }>("config.get", {}),
      );
      expect(typeof current.hash).toBe("string");
      expect(typeof current.configRevisionHash).toBe("string");
      expect(typeof current.appliedConfigHash).toBe("string");
      expect(current.applyFailed === true).toBe(false);
      return current;
    };
    const propose = async (key: string, value: string, action: "set" | "set-ref" = "set") => {
      const message = await chat(`config ${action} ${key} ${value}`);
      expect(message.includes(key)).toBe(true);
      const before = await revision();
      const change = createDeferred<string>();
      let committed = false;
      onCommit = (hash) => {
        if (hash !== before.hash) {
          committed = true;
          change.resolve(hash);
        }
      };
      return {
        get committed() {
          return committed;
        },
        async accepted(runtimeApplied: boolean) {
          const hash = await wait(change.promise);
          onCommit = undefined;
          const after = await revision();
          expect(after.hash === hash).toBe(true);
          expect(after.configRevisionHash !== before.configRevisionHash).toBe(true);
          expect(after.appliedConfigHash === after.configRevisionHash).toBe(runtimeApplied);
          expect(after.appliedConfigHash !== before.appliedConfigHash).toBe(runtimeApplied);
        },
      };
    };
    const expectAcceptedOff = (reply: string) => {
      expect(reply.includes("Saved")).toBe(true);
      expect(/Gateway accepted/i.test(reply)).toBe(true);
      expect(/automatic reload is off/i.test(reply)).toBe(true);
      expect(
        /failed|not confirmed|retry|inspect|saved and applied|waiting to apply/i.test(reply),
      ).toBe(false);
    };
    const activeInvite = () => getRuntimeConfigSnapshot()?.gateway?.controlUi?.communityInvite;
    expect(activeInvite() === false).toBe(true);
    stage("reload-off-approval");
    const off = await propose("gateway.reload.mode", "off");
    const offReply = await chat("yes");
    stage("reload-off-replied");
    expectAcceptedOff(offReply);
    expect(/restart the gateway|gateway restart (?:is )?required/i.test(offReply)).toBe(false);
    await off.accepted(false);
    expect((await saved("gateway.reload.mode")) === "off").toBe(true);
    expect(getRuntimeConfigSnapshot()?.gateway?.reload?.mode === "off").toBe(false);
    expect(gateway.starts).toBe(1);
    stage("reload-off-accepted");

    const hot = await propose("gateway.controlUi.communityInvite", "true");
    const hotReply = await chat("yes");
    expectAcceptedOff(hotReply);
    expect(/restart the gateway/i.test(hotReply)).toBe(true);
    await hot.accepted(false);
    expect((await saved("gateway.controlUi.communityInvite")) === true).toBe(true);
    expect(activeInvite() === false).toBe(true);
    stage("hot-saved-inactive");

    const hybrid = await propose("gateway.reload.mode", "hybrid");
    const hybridReply = await chat("yes");
    expect(hybridReply.includes("Saved. The Gateway processed the configuration update.")).toBe(
      true,
    );
    await hybrid.accepted(true);
    expect((await saved("gateway.reload.mode")) === "hybrid").toBe(true);
    expect(activeInvite() === true).toBe(true);
    expect(gateway.starts).toBe(1);
    stage("hybrid-applied");

    const identity = getRuntimeConfigSnapshot()?.gateway?.auth?.token;
    assert(typeof identity === "string" && identity !== replacement);
    const tokenWrite = await propose("gateway.auth.token", "env SETUP_NEXT_AUTH", "set-ref");
    const tokenReply = await chat("yes");
    await tokenWrite.accepted(true);
    expect((await saved("gateway.auth.token.id")) === "SETUP_NEXT_AUTH").toBe(true);
    expect(getRuntimeConfigSnapshot()?.gateway?.auth?.token === identity).toBe(true);
    expect(tokenReply.includes("Saved") && tokenReply.includes("startup override")).toBe(true);
    expect(
      [identity, replacement, "Saved and applied", "SETUP_NEXT_AUTH"].some((value) =>
        tokenReply.includes(value),
      ),
    ).toBe(false);
    stage("startup-override");

    const runId = randomUUID();
    await gateway.client.request("chat.send", {
      sessionKey: "agent:main:dashboard:" + randomUUID(),
      message: HOLD,
      idempotencyKey: runId,
      deliver: false,
    });
    await wait(held.promise);
    const record = getActivePluginRegistry()?.plugins.find((item) => item.id === PLUGIN);
    assert(record);
    const instance = getPluginInstance(record);
    assert(instance);
    expect(instance.retentionSnapshot().total).toBeGreaterThan(0);
    const pluginPath = `plugins.entries.${PLUGIN}.config.value`;
    stage("setup-proposal");
    const proposal = await chat(`config set ${pluginPath} new`);
    expect(proposal.includes("new")).toBe(true);
    expect((await saved(pluginPath)) === "old").toBe(true);
    stage("setup-approval");
    const approved = await chat("yes");
    expect(approved.includes("Saved; waiting to apply.")).toBe(true);
    expect(approved.includes("The Gateway processed the configuration update.")).toBe(false);
    expect((await saved(pluginPath)) === "new").toBe(true);
    expect(activeValue() === "old").toBe(true);
    expect(instance.retentionSnapshot().total).toBeGreaterThan(0);
    stage("plugin-saved-waiting");
    release.resolve();
    const waitForTurn = async (id: string) => {
      const { status } = await wait(
        client.request<{ status: string }>("agent.wait", { runId: id, timeoutMs: 30_000 }),
      );
      expect(status === "ok").toBe(true);
    };
    await waitForTurn(runId);
    await wait(applied.promise);
    stage("runtime-applied");
    expect(activeValue() === "new").toBe(true);
    expect(instance.retentionSnapshot().total).toBe(0);
    expect(gateway.starts, "Deferred application must not require a restart").toBe(1);
    const probeRunId = randomUUID();
    await gateway.client.request("chat.send", {
      sessionKey: "agent:main:dashboard:" + randomUUID(),
      message: PROBE,
      idempotencyKey: probeRunId,
      deliver: false,
    });
    expect(isDeepStrictEqual(await wait(newValue.promise), { value: "new" })).toBe(true);
    await waitForTurn(probeRunId);
    stage("plugin-probed");

    const heldOff = await propose("gateway.reload.mode", "off");
    const leaseAcquired = createDeferred();
    const releasePolicyLease = createDeferred();
    let policyLease: Promise<void> | undefined;
    const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
    const leaseSpy = vi
      .spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync")
      .mockImplementation(async (options, run) => {
        if (options.onHeld && !policyLease) {
          policyLease = withLease({ signal, processBound: true }, async () => {
            leaseAcquired.resolve();
            await releasePolicyLease.promise;
          });
          void policyLease.catch((error: unknown) => leaseAcquired.reject(error));
          await leaseAcquired.promise;
        }
        return await withLease(options, run);
      });
    try {
      stage("reload-switch-approval");
      const policyReply = await chat("yes");
      assert(policyLease, "The policy write must wait on a real lifecycle lease");
      expect(policyReply.includes("Saved; waiting to apply.")).toBe(true);
      expect(policyReply.includes("waiting for the plugin lifecycle lease")).toBe(true);
      expect(
        policyReply.includes("Changing the reload mode alone does not require a restart"),
      ).toBe(true);
      expect(policyReply.includes("Restart the Gateway to apply the saved change")).toBe(false);
      expect(policyReply.includes("No retry is needed.")).toBe(true);
      expect((await saved("gateway.reload.mode")) === "off").toBe(true);
      expect(heldOff.committed).toBe(false);
      expect(gateway.starts).toBe(1);
      stage("reload-switch-deferred");
    } finally {
      releasePolicyLease.resolve();
      await policyLease;
      leaseSpy.mockRestore();
    }
    await heldOff.accepted(false);
    expect(gateway.starts, "The reload switch alone must not restart the Gateway").toBe(1);
    expect(activeValue() === "new").toBe(true);
    stage("reload-switch-accepted");
  } finally {
    stage("cleanup");
    process.stderr.write(`SETUP_PRODUCT_STARTS ${gateway?.starts ?? 0}\n`);
    release.resolve();
    unwatch();
    await model?.close();
    if (gateway) {
      await gateway.stop();
    }
    await state.cleanup();
  }
});
