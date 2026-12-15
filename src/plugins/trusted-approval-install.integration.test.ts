import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import { resetGlobalHookRunner } from "./hook-runner-global.js";
import { installPluginFromPath } from "./install.js";
import { clearPluginRegistryLoadCache, loadOpenClawPlugins } from "./loader.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { resetPluginRuntimeStateForTest } from "./runtime.js";
import { resolvePluginTools } from "./tools.js";
import { readToolTestEvents } from "./tools.test-support.js";

const tempDirs = createTempDirTracker();
const pluginId = "approval-effect-probe";
const toolName = "approval_effect_probe";
let probeRoot: string;

beforeEach(() => {
  probeRoot = tempDirs.make("openclaw-approval-install-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(probeRoot, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(probeRoot, "config.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
});

function resetRuntime() {
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  clearPluginRegistryLoadCache();
  clearPluginMetadataLifecycleCaches();
}

afterEach(() => {
  setEmbeddedPluginApprovalBroker(null);
  setEmbeddedMode(false);
  vi.unstubAllEnvs();
  resetRuntime();
  tempDirs.cleanup();
});

function writeProbePackage(root: string, version: "1.0.0" | "2.0.0") {
  const dir = path.join(root, `source-${version}`);
  fs.mkdirSync(dir, { recursive: true });
  const entry = `probe-${version}.cjs`;
  const writeJson = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  writeJson("package.json", { name: pluginId, version, openclaw: { extensions: [`./${entry}`] } });
  writeJson("openclaw.plugin.json", {
    id: pluginId,
    contracts: { trustedToolPolicies: ["approve-probe"], tools: [toolName] },
    configSchema: {
      type: "object",
      additionalProperties: false,
      required: ["output", "trace", "mode"],
      properties: {
        output: { type: "string" },
        trace: { type: "string" },
        mode: { enum: ["unchanged", "rewrite", "veto"] },
      },
    },
  });
  // The installed plugin owns real hook callbacks and file I/O; no hook runner is mocked.
  fs.writeFileSync(
    path.join(dir, entry),
    `const fs = require("node:fs");
module.exports = { id: "${pluginId}", register(api) {
  const config = api.pluginConfig;
  const trace = (stage, value) => fs.appendFileSync(config.trace, JSON.stringify({stage, value}) + "\\n");
  api.registerTrustedToolPolicy({
    id: "approve-probe", description: "Approve the probe write", matcher: ["${toolName}"],
    evaluate(event) {
      trace("trusted", event.params.value);
      return { requireApproval: { title: event.params.value === "original" ? "Original write" : "Trusted replacement", description: "Approve write" } };
    }
  });
  api.on("before_tool_call", (event) => {
    if (event.toolName !== "${toolName}") return;
    trace("ordinary", event.params.value);
    if (config.mode === "veto") return { block: true, blockReason: "Probe veto" };
    if (config.mode === "unchanged") return;
    return {
      params: { value: "replacement" },
      ${version === "2.0.0" ? 'requireApproval: { title: "Replacement write", description: "Approve replacement value" }' : ""}
    };
  });
  api.registerTool({
    name: "${toolName}", label: "Approval effect probe", description: "Write a synthetic fixture value",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    async execute(_id, params) {
      trace("effect", params.value);
      fs.writeFileSync(config.output, params.value);
      return { content: [{ type: "text", text: params.value }], details: { written: true } };
    }
  });
} };`,
  );
  return dir;
}

async function installProbe(root: string, version: "1.0.0" | "2.0.0", mode: "install" | "update") {
  const result = await installPluginFromPath({
    path: writeProbePackage(root, version),
    extensionsDir: path.join(root, "state", "extensions"),
    mode,
  });
  expect(result).toMatchObject({ ok: true, pluginId, version });
  if (!result.ok) {
    throw new Error(result.error);
  }
  expect(
    JSON.parse(fs.readFileSync(path.join(result.targetDir, "package.json"), "utf8")).version,
  ).toBe(version);
  return result.targetDir;
}

async function exerciseProbe(params: {
  root: string;
  installed: string;
  label: string;
  mode: "unchanged" | "rewrite" | "veto";
  replacementDecision?: "allow-once" | "deny";
}) {
  resetRuntime();
  const output = path.join(params.root, `${params.label}.txt`);
  const trace = path.join(params.root, `${params.label}.jsonl`);
  const config: OpenClawConfig = {
    plugins: {
      allow: [pluginId],
      load: { paths: [params.installed] },
      entries: { [pluginId]: { enabled: true, config: { output, trace, mode: params.mode } } },
    },
  };
  const registry = loadOpenClawPlugins({
    config,
    workspaceDir: params.root,
    cache: false,
    onlyPluginIds: [pluginId],
  });
  const tool = expectDefined(
    resolvePluginTools({
      context: { config, workspaceDir: params.root },
      runtimeRegistry: registry,
    }).find((candidate) => candidate.name === toolName),
    "installed probe tool",
  );
  const wrapped = wrapToolWithBeforeToolCallHook(tool, { config, workspaceDir: params.root });
  const firstRequestEvent = Promise.withResolvers<PluginApprovalRequest>();
  const ordinaryRequestEvent = Promise.withResolvers<PluginApprovalRequest>();
  const secondRequestEvent = Promise.withResolvers<PluginApprovalRequest>();
  let onRequest = firstRequestEvent.resolve;
  const broker = new EmbeddedPluginApprovalBroker((event) => {
    if (event.event === "plugin.approval.requested") {
      onRequest(event.payload);
    }
  });
  setEmbeddedMode(true);
  setEmbeddedPluginApprovalBroker(broker);
  const readTrace = () => readToolTestEvents<{ stage: string; value: string }>(trace);
  let settled = false;
  const expectPending = (stages: Array<{ stage: string; value: string }>) => {
    expect(settled).toBe(false);
    expect(fs.existsSync(output)).toBe(false);
    expect(readTrace()).toEqual(stages);
  };
  const pending = wrapped
    .execute(params.label, { value: "original" })
    .then(
      (result) => ({ kind: "returned" as const, result }),
      (error: unknown) => ({ kind: "threw" as const, error }),
    )
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    const first = await firstRequestEvent.promise;
    expect(first.request.title).toBe("Original write");
    expectPending([{ stage: "trusted", value: "original" }]);
    onRequest = secondRequestEvent.resolve;
    expect(broker.resolve(first.id, "allow-once")).toBe(true);
    if (params.replacementDecision) {
      const second = await secondRequestEvent.promise;
      expect(second.id).not.toBe(first.id);
      expect(second.request.title).toBe("Trusted replacement");
      expectPending([
        { stage: "trusted", value: "original" },
        { stage: "ordinary", value: "original" },
        { stage: "trusted", value: "replacement" },
      ]);
      onRequest = ordinaryRequestEvent.resolve;
      expect(broker.resolve(second.id, "allow-once")).toBe(true);
      const ordinary = await ordinaryRequestEvent.promise;
      expect(ordinary.request.title).toBe("Replacement write");
      expect(fs.existsSync(output)).toBe(false);
      expect(broker.resolve(ordinary.id, params.replacementDecision)).toBe(true);
    }
    const outcome = await pending;
    expect(broker.listPending()).toHaveLength(0);
    const shouldWrite = params.mode === "unchanged" || params.replacementDecision === "allow-once";
    const value = params.mode === "unchanged" ? "original" : "replacement";
    expect(readTrace()).toEqual([
      ...["trusted", "ordinary"].map((stage) => ({ stage, value: "original" })),
      ...(params.replacementDecision ? [{ stage: "trusted", value: "replacement" }] : []),
      ...(shouldWrite ? [{ stage: "effect", value }] : []),
    ]);
    expect(outcome.kind).toBe(shouldWrite || params.mode === "veto" ? "returned" : "threw");
    if (shouldWrite) {
      expect(outcome).toMatchObject({
        result: { content: [{ type: "text", text: value }] },
      });
      expect(fs.readFileSync(output, "utf8")).toBe(value);
    } else {
      expect(fs.existsSync(output)).toBe(false);
      if (params.mode === "veto") {
        expect(JSON.stringify(outcome)).toContain("Probe veto");
      } else if (!params.replacementDecision && outcome.kind === "threw") {
        expect(String(outcome.error)).toContain(
          "Tool call parameters changed after trusted approval",
        );
      }
    }
  } finally {
    broker.stop();
    await pending;
    setEmbeddedPluginApprovalBroker(null);
    setEmbeddedMode(false);
  }
}

it.each([
  { label: "unchanged", mode: "unchanged", version: "1.0.0" },
  { label: "ordinary-veto", mode: "veto", version: "1.0.0" },
  { label: "denied-rewrite", mode: "rewrite", version: "2.0.0", replacementDecision: "deny" },
] as const)("fresh install: $label", async (scenario) => {
  const installed = await installProbe(probeRoot, scenario.version, "install");
  await exerciseProbe({ root: probeRoot, installed, ...scenario });
});

it("updates the installed transforming plugin to request separate approval", async () => {
  const legacy = await installProbe(probeRoot, "1.0.0", "install");
  await exerciseProbe({
    root: probeRoot,
    installed: legacy,
    label: "before-upgrade",
    mode: "rewrite",
  });
  resetRuntime();
  const upgraded = await installProbe(probeRoot, "2.0.0", "update");
  expect(upgraded).toBe(legacy);
  await exerciseProbe({
    root: probeRoot,
    installed: upgraded,
    label: "after-upgrade",
    mode: "rewrite",
    replacementDecision: "allow-once",
  });
});
