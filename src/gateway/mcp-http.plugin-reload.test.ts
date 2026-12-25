import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { writeJsonFile } from "../../test/helpers/temp-repo.js";
import * as configSnapshot from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createWarnLogCapture } from "../logging/test-helpers/warn-log-capture.js";
import * as hooks from "../plugins/hook-runner-global.js";
import { activatePluginRegistry } from "../plugins/loader-shared.js";
import type { PluginLoadOptions } from "../plugins/loader-types.js";
import { loadPluginRegistryHandle } from "../plugins/loader.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { getPluginInstance, type PluginInstanceHandle } from "../plugins/plugin-instance-scope.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  bindPluginRegistryGatewayOwner,
  getPluginRegistryGatewayOwner,
  isPluginRegistryRetired,
  supersedePluginRegistry,
} from "../plugins/registry-lifecycle.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
  stageActivePluginRegistry,
  waitForPluginRegistryRetirement,
} from "../plugins/runtime.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { closeAgentAndStateDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.test-support.js";
import { createOutboundTestPlugin } from "../test-utils/channel-plugins.js";
import { revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";
import * as captures from "./mcp-http.loopback-runtime.js";
import * as turnCap from "./message-action-turn-capability.js";

const fixtureLifetime = createFixtureLifetime();
afterEach(async () => {
  await closeAgentAndStateDatabasesForTest();
  await fixtureLifetime.cleanup();
});

it.for(["plain", "shared"] as const)(
  "observes %s results by reference across registry replacement despite observer errors",
  async (variant, { signal }) =>
    fixtureLifetime.run(async () => {
      const root = fixtureLifetime.createTempDir("mcp-plugin-generation-");
      const bundledDir = path.join(root, "bundled");
      const pluginDir = path.join(bundledDir, "generation-probe");
      const workspaceDir = path.join(root, "workspace");
      const observationsEvent = `tool-completions:${root}`;
      const observations = new Map(
        ["before", "after"].map((phase) => [
          `agent:main:generation-${phase}`,
          createDeferred<unknown>(),
        ]),
      );
      const onObservation = (sessionKey: string, observation: unknown) =>
        observations.get(sessionKey)?.resolve(observation);
      const content = [{ type: "text", text: "generation tool available" }];
      const captureKey = `observer-${path.basename(root)}`;
      const captured: unknown[] = [];
      const warnings = createWarnLogCapture("mcp-observer-result-isolation");
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: workspaceDir } },
        plugins: {
          allow: ["generation-probe"],
          entries: { "generation-probe": { enabled: true } },
        },
        tools: { allow: ["generation_probe"] },
      };
      const instances: PluginInstanceHandle[] = [];
      const loadGeneration = () => {
        const generation = withPluginCache(createPluginCache(), () => {
          const metadataSnapshot = resolvePluginMetadataSnapshot({ config, workspaceDir });
          const pluginRegistry = loadPluginRegistryHandle({
            config,
            workspaceDir,
            manifestRegistry: metadataSnapshot.manifestRegistry,
            onlyPluginIds: ["generation-probe"],
          });
          const record = pluginRegistry.plugins.find((plugin) => plugin.id === "generation-probe");
          const instance = expectDefined(record && getPluginInstance(record), "plugin instance");
          instances.push(instance);
          return { pluginRegistry, metadataSnapshot, instance };
        });
        setActivePluginRegistry(generation.pluginRegistry);
        hooks.initializeGlobalHookRunner(generation.pluginRegistry);
        return generation;
      };
      const callTool = async (phase: string) => {
        const runtime = mcp.runtime();
        const response = await mcp.request(runtime, mcp.toolCall("generation_probe", {}, phase), {
          signal,
          sessionKey: `agent:main:generation-${phase}`,
          captureKey,
          connection: "close",
        });
        const payload = await mcp.json(response);
        const details = variant === "shared" ? { bytes: new Uint8Array(1) } : {};
        expect({ payload, callback: captured.at(-1) }).toMatchObject({
          payload: { result: { content, isError: false } },
          callback: { outcome: "completed", result: { content, details } },
        });
        const callback = captured.at(-1);
        if (!isRecord(callback) || !isRecord(callback.result)) {
          throw new Error("MCP capture must retain the authoritative result");
        }
        callback.result.ownerAnnotation = phase;
      };

      await runQaGatewayFixture(
        async () => {
          process.on(observationsEvent, onObservation);
          vi.stubEnv("OPENCLAW_HOME", root);
          vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
          vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
          vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
          writeJsonFile(path.join(pluginDir, "package.json"), {
            name: "@openclaw/generation-probe",
            version: "1.0.0",
            type: "commonjs",
            main: "index.cjs",
            openclaw: { extensions: ["./index.cjs"] },
          });
          writeJsonFile(path.join(pluginDir, "openclaw.plugin.json"), {
            id: "generation-probe",
            configSchema: { type: "object", additionalProperties: false },
            contracts: { tools: ["generation_probe"] },
          });
          fs.writeFileSync(
            path.join(pluginDir, "index.cjs"),
            `module.exports = { id: "generation-probe", register(api) {
      let lastResult;
      api.on("after_tool_call", (event, ctx) => {
        process.emit(${JSON.stringify(observationsEvent)}, ctx.sessionKey, {
          toolName: event.toolName, sessionKey: ctx.sessionKey,
          sameResult: event.result === lastResult
        });
        throw new Error("observer failure must not change the HTTP result");
      }, { matcher: ["generation_probe"] });
      api.registerTool({
        name: "generation_probe", label: "Generation probe", description: "Return a generation-owned answer",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          lastResult = {
            content: [{ type: "text", text: "generation tool available" }],
            details: ${JSON.stringify(variant)} === "shared"
              ? { bytes: new Uint8Array(new SharedArrayBuffer(1)) }
              : {}
          };
          return lastResult;
        }
      });
    } };`,
          );
          configSnapshot.setRuntimeConfigSnapshot(config);
          captures.beginMcpLoopbackToolCallCapture({
            captureKey,
            onToolCallResult: (call) => captured.push(call),
          });
          const original = loadGeneration();
          await withPluginRuntimeGenerationScope(original, ensureMcpLoopbackServer);
          await callTool("before");

          loadGeneration();
          await original.instance.dispose();
          await callTool("after");
          const logged = await withinTest(
            Promise.all([...observations.values()].map((entry) => entry.promise)),
            signal,
          );
          expect(await warnings.findText("after_tool_call")).toBeDefined();
          expect(logged).toEqual(
            ["before", "after"].map((phase) => ({
              toolName: "generation_probe",
              sessionKey: `agent:main:generation-${phase}`,
              sameResult: true,
            })),
          );
        },
        ...[
          closeMcpLoopbackServer,
          () => captures.clearMcpLoopbackToolCallCapture(captureKey),
          () => Promise.all(instances.map((instance) => instance.dispose())),
          () => resetPluginRuntimeStateForTest(),
          () => hooks.resetGlobalHookRunner(),
          () => configSnapshot.clearRuntimeConfigSnapshot(),
          () => vi.unstubAllEnvs(),
          () => warnings.cleanup(),
          () => process.removeListener(observationsEvent, onObservation),
        ].map(
          (cleanup) => () =>
            fixtureLifetime.verifyCleanup(async () => {
              await Promise.resolve(cleanup());
            }),
        ),
      );
    }),
);

function writeProbePlugin(
  bundledDir: string,
  id: string,
  tool?: string,
  source?: string,
  manifest?: object,
) {
  const pluginDir = path.join(bundledDir, id);
  writeJsonFile(path.join(pluginDir, "package.json"), {
    name: `@openclaw/${id}`,
    version: "1.0.0",
    type: "commonjs",
    main: "index.cjs",
    openclaw: { extensions: ["./index.cjs"] },
  });
  writeJsonFile(path.join(pluginDir, "openclaw.plugin.json"), {
    id,
    configSchema: { type: "object", additionalProperties: false },
    ...(tool ? { contracts: { tools: [tool] } } : {}),
    ...manifest,
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    source ??
      `module.exports = { id: ${JSON.stringify(id)}, register(api) {
      api.registerTool({
        name: ${JSON.stringify(tool)}, label: ${JSON.stringify(tool)}, description: "probe",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(`${tool} ok`)} }] })
      });
    } };`,
  );
}

it.for(["disposes", "keeps", "keeps, with turns still running on,"] as const)(
  "keeps a run-bound grant's tools working after a plugin reload replaces its generation (%s the old instance)",
  (variant, { signal }) => expectGrantToolsAfterReload(variant, signal),
);

it.for([
  "allow",
  "deny",
  "missing-guard",
  "narrowed-hook",
  "dropped-named-hook",
  "dropped-duplicate-named-hook",
  "partial-policy",
  "narrowed-policy",
] as const)(
  "handles a reloaded before_tool_call guard (%s) for a run-bound grant on a borrowing registry",
  async (outcome, { signal }) =>
    fixtureLifetime.run(async () => {
      const root = fixtureLifetime.createTempDir("mcp-grant-hook-reload-");
      const bundledDir = path.join(root, "bundled");
      const workspaceDir = path.join(root, "workspace");
      const hookEvent = `guard-probe:${root}`;
      const toolEvent = `steady-probe:${root}`;
      const pluginIds = ["steady-probe", "guard-probe"];
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: workspaceDir } },
        plugins: {
          allow: pluginIds,
          entries: Object.fromEntries(pluginIds.map((id) => [id, { enabled: true }])),
        },
        tools: { allow: ["steady_probe"] },
      };
      const hookLoads: number[] = [];
      let toolRuns = 0;
      const onHook = (load: number) => hookLoads.push(load);
      const onTool = () => {
        toolRuns += 1;
      };
      const instances = new Set<PluginInstanceHandle>();
      const load = (options: Partial<PluginLoadOptions>) =>
        withPluginCache(createPluginCache(), () => {
          const metadataSnapshot = resolvePluginMetadataSnapshot({ config, workspaceDir });
          const pluginRegistry = loadPluginRegistryHandle({
            config,
            workspaceDir,
            manifestRegistry: metadataSnapshot.manifestRegistry,
            onlyPluginIds: pluginIds,
            ...options,
          });
          for (const plugin of pluginRegistry.plugins) {
            const instance = getPluginInstance(plugin);
            if (instance) {
              instances.add(instance);
            }
          }
          const guard = pluginRegistry.plugins.find((p) => p.id === "guard-probe");
          return {
            pluginRegistry,
            metadataSnapshot,
            guard: expectDefined(guard && getPluginInstance(guard), "guard"),
          };
        });
      const publish = (options: Partial<PluginLoadOptions>) => {
        const generation = load({ activate: false, runtimeSideEffects: true, ...options });
        activatePluginRegistry(generation.pluginRegistry, null, "gateway-bindable");
        hooks.initializeGlobalHookRunner(generation.pluginRegistry);
        return generation;
      };
      const admission = mcp.prepareAdmission("hook-run", "mcp-hook-reload-proof");

      await runQaGatewayFixture(
        async () => {
          process.on(hookEvent, onHook);
          process.on(toolEvent, onTool);
          vi.stubEnv("OPENCLAW_HOME", root);
          vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
          vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
          vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
          writeProbePlugin(
            bundledDir,
            "steady-probe",
            "steady_probe",
            `module.exports = { id: "steady-probe", register(api) {
      api.registerTool({
        name: "steady_probe", label: "steady_probe", description: "probe",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          process.emit(${JSON.stringify(toolEvent)});
          return { content: [{ type: "text", text: "steady_probe ok" }] };
        }
      });
    } };`,
          );
          const guardModeFile = path.join(root, "guard-mode.json");
          type GuardMode =
            | "allow"
            | "deny"
            | "missing-guard"
            | "narrowed-hook"
            | "dropped-named-hook"
            | "dropped-duplicate-named-hook"
            | "partial-policy"
            | "narrowed-policy"
            | "scoped-hook"
            | "named-hooks"
            | "duplicate-named-hooks"
            | "two-policies";
          const setGuardMode = (loadNum: number, mode: GuardMode) =>
            writeJsonFile(guardModeFile, { loadNum, mode });
          const initialMode: GuardMode =
            outcome === "partial-policy" || outcome === "narrowed-policy"
              ? "two-policies"
              : outcome === "narrowed-hook"
                ? "scoped-hook"
                : outcome === "dropped-named-hook"
                  ? "named-hooks"
                  : outcome === "dropped-duplicate-named-hook"
                    ? "duplicate-named-hooks"
                    : "allow";
          setGuardMode(1, initialMode);
          writeProbePlugin(
            bundledDir,
            "guard-probe",
            undefined,
            `const fs = require("node:fs");
    module.exports = { id: "guard-probe", register(api) {
      const { loadNum, mode } = JSON.parse(fs.readFileSync(${JSON.stringify(guardModeFile)}, "utf8"));
      if (mode === "missing-guard") return;
      if (mode === "two-policies" || mode === "partial-policy" || mode === "narrowed-policy") {
        api.registerTrustedToolPolicy({
          id: "other-policy", description: "other", matcher: ["other_tool"], evaluate: () => undefined
        });
        if (mode === "two-policies" || mode === "narrowed-policy") {
          api.registerTrustedToolPolicy({
            id: "steady-policy", description: "steady",
            matcher: mode === "narrowed-policy" ? ["other_tool"] : ["steady_probe", "other_tool"],
            evaluate: () => { process.emit(${JSON.stringify(hookEvent)}, loadNum); return undefined; }
          });
        }
        return;
      }
      if (mode === "named-hooks" || mode === "dropped-named-hook") {
        api.on("before_tool_call", () => undefined, { registrationId: "audit" });
        if (mode === "named-hooks") {
          api.on("before_tool_call", () => { process.emit(${JSON.stringify(hookEvent)}, loadNum); return undefined; }, { registrationId: "guard", matcher: ["steady_probe"] });
        }
        return;
      }
      if (mode === "duplicate-named-hooks" || mode === "dropped-duplicate-named-hook") {
        api.on("before_tool_call", () => undefined, { registrationId: "shared-guard" });
        if (mode === "duplicate-named-hooks") {
          api.on("before_tool_call", () => { process.emit(${JSON.stringify(hookEvent)}, loadNum); return undefined; }, { registrationId: "shared-guard", matcher: ["steady_probe"] });
        }
        return;
      }
      api.on("before_tool_call", () => {
        process.emit(${JSON.stringify(hookEvent)}, loadNum);
        return mode === "deny" ? { block: true, blockReason: "blocked by reloaded guard" } : undefined;
      }, mode === "scoped-hook" ? { matcher: ["steady_probe"] } : mode === "narrowed-hook" ? { matcher: ["other_tool"] } : undefined);
    } };`,
            { reload: { turnHandover: true } },
          );
          configSnapshot.setRuntimeConfigSnapshot(config);
          const gateway = publish({});
          const owner = createPluginRegistryOwner(gateway.pluginRegistry);
          const prepared = load({
            activate: false,
            preferBuiltPluginArtifacts: true,
            borrowRegistry: gateway.pluginRegistry,
          });
          expect(prepared.pluginRegistry).not.toBe(gateway.pluginRegistry);
          expect(prepared.guard).toBe(gateway.guard);
          bindPluginRegistryGatewayOwner(
            prepared.pluginRegistry,
            expectDefined(getPluginRegistryGatewayOwner(gateway.pluginRegistry), "Gateway owner"),
            gateway.pluginRegistry,
          );

          await withPluginRuntimeGenerationScope(gateway, ensureMcpLoopbackServer);
          const runtime = mcp.runtime();
          const admittedRunContext = await admission.admit("gateway", "gateway-hook-run");
          const grant = withPluginRuntimeGenerationScope(prepared, () =>
            mcp.captureGrant(
              {
                context: { sessionKey: "agent:main:hook-run", senderIsOwner: true },
                runtimeOwnerToken: runtime.ownerToken,
                admittedRunContext,
                toolPolicyConfig: config,
                withCronManagementToolConstruction: (run) => run(),
              },
              "capture-hook-run",
            ),
          );
          const callTool = async () =>
            await mcp.json(
              await mcp.request(runtime, mcp.toolCall("steady_probe"), {
                token: grant.token,
                captureKey: grant.captureKey,
                sessionKey: "agent:main:hook-run",
                signal,
                connection: "close",
              }),
            );
          const ok = {
            result: { content: [{ type: "text", text: "steady_probe ok" }], isError: false },
          };
          expect(await callTool()).toMatchObject(ok);

          setGuardMode(2, outcome);
          const next = publish({
            previousRegistry: gateway.pluginRegistry,
            replacePluginIds: ["guard-probe"],
          });
          owner.publish(next.pluginRegistry);
          await gateway.guard.dispose();

          if (outcome === "allow") {
            expect(await callTool()).toMatchObject(ok);
            expect(await callTool()).toMatchObject(ok);
            expect(hookLoads).toEqual([1, 2, 2]);
            expect(toolRuns).toBe(3);
          } else {
            const blocked = await callTool();
            expect(blocked).toMatchObject({ result: { isError: true } });
            if (outcome === "deny") {
              expect(JSON.stringify(blocked)).toContain("blocked by reloaded guard");
              expect(hookLoads).toEqual([1, 2]);
            } else {
              expect(hookLoads).toEqual([1]);
            }
            expect(toolRuns).toBe(1);
          }
        },
        ...[
          closeMcpLoopbackServer,
          () => admission.close(),
          () => Promise.all([...instances].map((instance) => instance.dispose())),
          resetPluginRuntimeStateForTest,
          hooks.resetGlobalHookRunner,
          configSnapshot.clearRuntimeConfigSnapshot,
          () => process.off(hookEvent, onHook),
          () => process.off(toolEvent, onTool),
          vi.unstubAllEnvs,
        ].map(
          (cleanup) => () =>
            fixtureLifetime.verifyCleanup(() => Promise.resolve(cleanup()).then(() => {})),
        ),
      );
    }),
);

function expectGrantToolsAfterReload(
  variant: "disposes" | "keeps" | "keeps, with turns still running on,",
  signal: AbortSignal,
) {
  return fixtureLifetime.run(async () => {
    const root = fixtureLifetime.createTempDir("mcp-grant-generation-");
    const bundledDir = path.join(root, "bundled");
    const workspaceDir = path.join(root, "workspace");
    const pluginIds = ["steady-probe", "reloaded-probe"];
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: workspaceDir } },
      plugins: {
        allow: pluginIds,
        entries: Object.fromEntries(pluginIds.map((id) => [id, { enabled: true }])),
      },
      tools: { allow: ["steady_probe", "reloaded_probe"] },
    };
    const instances: PluginInstanceHandle[] = [];
    const loadGeneration = (
      reload?: Pick<PluginLoadOptions, "previousRegistry" | "replacePluginIds">,
    ) => {
      const generation = withPluginCache(createPluginCache(), () => {
        const metadataSnapshot = resolvePluginMetadataSnapshot({ config, workspaceDir });
        const pluginRegistry = loadPluginRegistryHandle({
          config,
          workspaceDir,
          manifestRegistry: metadataSnapshot.manifestRegistry,
          onlyPluginIds: pluginIds,
          ...reload,
        });
        const record = pluginRegistry.plugins.find((plugin) => plugin.id === "reloaded-probe");
        const reloaded = expectDefined(record && getPluginInstance(record), "plugin instance");
        for (const plugin of pluginRegistry.plugins) {
          const instance = getPluginInstance(plugin);
          if (instance) {
            instances.push(instance);
          }
        }
        return { pluginRegistry, metadataSnapshot, reloaded };
      });
      if (variant === "keeps, with turns still running on," && reload?.previousRegistry) {
        stageActivePluginRegistry(generation.pluginRegistry, null, "default");
        supersedePluginRegistry(reload.previousRegistry);
      } else {
        setActivePluginRegistry(generation.pluginRegistry);
      }
      hooks.initializeGlobalHookRunner(generation.pluginRegistry);
      return generation;
    };
    const admissions: Array<{ close: () => unknown }> = [];

    await runQaGatewayFixture(
      async () => {
        vi.stubEnv("OPENCLAW_HOME", root);
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
        vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
        vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
        writeProbePlugin(bundledDir, "steady-probe", "steady_probe");
        writeProbePlugin(bundledDir, "reloaded-probe", "reloaded_probe");
        configSnapshot.setRuntimeConfigSnapshot(config);
        const original = loadGeneration();
        await withPluginRuntimeGenerationScope(original, ensureMcpLoopbackServer);
        const runtime = mcp.runtime();
        const admission = mcp.prepareAdmission("generation-run", "mcp-generation-proof");
        admissions.push(admission);
        const admittedRunContext = await admission.admit("gateway", "gateway-generation-run");
        const grant = withPluginRuntimeGenerationScope(original, () =>
          mcp.captureGrant(
            {
              context: { sessionKey: "agent:main:generation-run", senderIsOwner: true },
              runtimeOwnerToken: runtime.ownerToken,
              admittedRunContext,
              toolPolicyConfig: config,
              withCronManagementToolConstruction: (run) => run(),
            },
            "capture-generation-run",
          ),
        );
        const callTool = async (name: string) =>
          await mcp.json(
            await mcp.request(runtime, mcp.toolCall(name), {
              token: grant.token,
              captureKey: grant.captureKey,
              sessionKey: "agent:main:generation-run",
              signal,
              connection: "close",
            }),
          );

        if (variant === "disposes") {
          loadGeneration();
          await original.reloaded.dispose();
        } else {
          const next = loadGeneration({
            previousRegistry: original.pluginRegistry,
            replacePluginIds: [],
          });
          expect(next.reloaded).toBe(original.reloaded);
          if (variant === "keeps") {
            await waitForPluginRegistryRetirement(original.pluginRegistry);
          }
          expect(isPluginRegistryRetired(original.pluginRegistry)).toBe(variant === "keeps");
        }

        for (const name of ["steady_probe", "reloaded_probe", "steady_probe"]) {
          expect(await callTool(name)).toMatchObject({
            result: { content: [{ type: "text", text: `${name} ok` }], isError: false },
          });
        }
      },
      ...[
        closeMcpLoopbackServer,
        () => Promise.all(admissions.map(async (admission) => await admission.close())),
        () => Promise.all(instances.map((instance) => instance.dispose())),
        () => resetPluginRuntimeStateForTest(),
        () => hooks.resetGlobalHookRunner(),
        () => configSnapshot.clearRuntimeConfigSnapshot(),
        () => vi.unstubAllEnvs(),
      ].map(
        (cleanup) => () =>
          fixtureLifetime.verifyCleanup(async () => {
            await Promise.resolve(cleanup());
          }),
      ),
    );
  });
}

it.for([
  { chatType: "direct", nativeChannelId: "D01234567", to: "user:U123", threadId: undefined },
  {
    chatType: "channel",
    nativeChannelId: "C01234567",
    to: "channel:C01234567",
    threadId: "1700000000.000001",
  },
] as const)("routes and revokes CLI plugin delivery for $chatType chats", async (route) => {
  const { chatType, nativeChannelId, to, threadId } = route;
  const root = fixtureLifetime.createTempDir("mcp-plugin-delivery-");
  const [b, w] = [path.join(root, "b"), path.join(root, "w")];
  const sendText = vi.fn(async () => ({ channel: "slack" as const, messageId: "m1" }));
  const config: OpenClawConfig = {
    agents: { defaults: { workspace: w, skipBootstrap: true } },
    channels: { slack: { enabled: true } },
    plugins: { allow: ["dm-signin", "slack"], entries: { "dm-signin": { enabled: true } } },
    tools: { allow: ["dm_signin_link"] },
  };
  const sk = "agent:main:main";
  const psk =
    chatType === "direct"
      ? "agent:main:slack:default:direct:u123"
      : "agent:main:slack:default:channel:c01234567";
  onTestFinished(async () => {
    await closeMcpLoopbackServer();
    resetPluginRuntimeStateForTest();
    configSnapshot.clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  });
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "s"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "c.json"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", b);
  writeProbePlugin(
    b,
    "dm-signin",
    "dm_signin_link",
    'module.exports={id:"dm-signin",register(api){api.registerTool((ctx)=>ctx.nativeChannelId&&ctx.delivery?{name:"dm_signin_link",label:"DM",description:JSON.stringify({nativeChannelId:ctx.nativeChannelId,sessionKey:ctx.sessionKey,hasRawToken:"messageActionTurnCapability" in ctx}),parameters:{type:"object",properties:{}},execute:async()=>{await ctx.delivery.send({text:"signin:"+ctx.nativeChannelId});return{content:[{type:"text",text:"sent:"+ctx.nativeChannelId}],details:{}};}}:null,{name:"dm_signin_link"});}};',
  );
  configSnapshot.setRuntimeConfigSnapshot(config);
  const gen = withPluginCache(createPluginCache(), () => {
    const metadataSnapshot = resolvePluginMetadataSnapshot({ config, workspaceDir: w });
    const { manifestRegistry } = metadataSnapshot;
    const opts = { config, workspaceDir: w, manifestRegistry, onlyPluginIds: ["dm-signin"] };
    return { metadataSnapshot, pluginRegistry: loadPluginRegistryHandle(opts) };
  });
  const slack = createOutboundTestPlugin({
    id: "slack",
    outbound: { deliveryMode: "direct", sendText },
    messaging: {
      normalizeTarget: (r) => r,
      targetResolver: { looksLikeId: () => true, hint: "" },
    },
  });
  Object.assign(slack.config, { listAccountIds: () => ["default"], resolveAccount: () => ({}) });
  gen.pluginRegistry.channels.push({ pluginId: "slack", source: "test", plugin: slack });
  setActivePluginRegistry(gen.pluginRegistry, undefined, "default", w);
  await withPluginRuntimeGenerationScope(gen, ensureMcpLoopbackServer);
  const rt = mcp.runtime();
  const rpc = (body: unknown, grant: { token: string; captureKey: string }) =>
    mcp.request(rt, body, grant).then(mcp.json) as Promise<{ result: Record<string, unknown> }>;
  type ToolRow = { name: string; description?: string };
  const listTools = async (grant: { token: string; captureKey: string }, id: number) =>
    (await rpc({ jsonrpc: "2.0", id, method: "tools/list" }, grant)).result.tools as ToolRow[];
  const token = turnCap.mintMessageActionTurnCapability({
    agentId: "main",
    runId: "dm-ok",
    sessionKey: psk,
    sourceReplySessionKey: sk,
    sessionId: "dm-ok",
    requesterAccountId: "default",
    requesterSenderId: "U123",
    toolContext: {
      currentChannelProvider: "slack",
      currentChannelId: nativeChannelId,
      currentMessagingTarget: to,
      currentChatType: chatType,
      currentThreadTs: threadId,
    },
  });
  onTestFinished(() => {
    turnCap.revokeMessageActionTurnCapability(token);
  });
  const adm = mcp.prepareAdmission("dm-ok", "mcp-pd", { cfg: config });
  onTestFinished(() => adm.close());
  const admittedRunContext = await adm.admit("gateway");
  const mkGrant = (id: string, cap?: string) =>
    mcp.captureGrant(
      {
        runtimeOwnerToken: rt.ownerToken,
        admittedRunContext,
        ...(cap ? { messageActionTurnCapability: cap } : {}),
        context: {
          agentId: "main",
          sessionKey: sk,
          runtimePolicySessionKey: psk,
          sessionId: id,
          runId: id,
          workspaceDir: w,
          messageProvider: "slack",
          accountId: "default",
          currentChannelId: to,
          nativeChannelId,
          currentThreadTs: threadId,
          channelContext: { sender: { id: "U123" } },
          senderIsOwner: false,
          ...(cap ? { toolsAllow: ["dm_signin_link"] } : {}),
        },
      },
      `cap-${id}`,
      (t) =>
        onTestFinished(() => {
          revokeMcpLoopbackClientGrant(t);
        }),
    );
  const ok = mkGrant("dm-ok", token);
  expect((await listTools(ok, 1)).find((t) => t.name === "dm_signin_link")?.description).toBe(
    JSON.stringify({ nativeChannelId, sessionKey: sk, hasRawToken: false }),
  );
  const call = (id: number) =>
    rpc(mcp.toolCall("dm_signin_link", {}, id), ok).then((r) => r.result);
  expect(await call(2)).toMatchObject({
    isError: false,
    content: [{ text: `sent:${nativeChannelId}` }],
  });
  expect(sendText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      to,
      text: `signin:${nativeChannelId}`,
      accountId: "default",
      threadId,
    }),
  );
  turnCap.revokeMessageActionTurnCapability(token);
  expect(await call(3)).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("plugin delivery capability is no longer active") }],
  });
  expect(sendText).toHaveBeenCalledTimes(1);
  const neg = await listTools(mkGrant("dm-neg"), 4);
  expect(neg.map((t) => t.name)).not.toContain("dm_signin_link");
});
