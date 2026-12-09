import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as mcpConfig from "../agents/agent-bundle-mcp-runtime-config.js";
import { createMcpProofPluginRegistry } from "../agents/mcp-connection-resolver.test-fixtures.js";
import { configFor, modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import * as doctorMetadata from "../commands/doctor/shared/plugin-metadata-snapshot-scope.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as discovery from "../plugins/discovery.js";
import * as manifests from "../plugins/manifest-registry.js";
import {
  getPluginCache,
  getPluginCacheRetirementSignal,
  type PluginCache,
} from "../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import * as pluginMigrations from "../plugins/plugin-state-migration-readiness.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import * as pluginTools from "../plugins/tools.js";
import { defaultRuntime } from "../runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { CORE_HEALTH_CHECKS } from "./doctor-core-checks.js";
import type { HealthFinding } from "./health-checks.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearPluginMetadataLifecycleCaches();
  resetPluginRuntimeStateForTest();
});

it.each([
  { mode: "doctor", fails: false, variant: "tools" },
  { mode: "lint", fails: false, variant: "deferred" },
  { mode: "lint", fails: false, variant: "rejected-deferral" },
  { mode: "lint", fails: true, variant: "tools" },
  { mode: "doctor", fails: false, variant: "missing-provider-collision" },
  { mode: "doctor", fails: false, variant: "provider-collision" },
  { mode: "doctor", fails: false, variant: "provider-without-tools" },
  { mode: "lint", fails: true, variant: "provider-collision" },
  { mode: "doctor", fails: false, variant: "legacy-provider-collision" },
  { mode: "doctor", fails: false, variant: "duplicate-provider-collision" },
  { mode: "doctor", fails: false, variant: "early-duplicate-provider-collision" },
  { mode: "doctor", fails: false, variant: "cleanup-errors" },
] as const)(
  "inspects each agent through one registration in $mode with detector failure=$fails ($variant)",
  async ({ mode, fails, variant }) => {
    const collision = variant.endsWith("collision");
    const withoutPluginTools = variant === "provider-without-tools";
    const toolName = collision ? "web_search" : "fleet_tool";
    const deferred = variant === "deferred" || variant === "rejected-deferral";
    const providerOnly =
      !deferred && variant !== "tools" && variant !== "missing-provider-collision";
    const providerFirst = variant === "early-duplicate-provider-collision";
    const providerPluginId = providerFirst ? "a-search-provider" : "z-search-provider";
    const duplicateProvider = variant === "duplicate-provider-collision" || providerFirst;
    const providerConfigured = providerOnly && (!duplicateProvider || providerFirst);
    const registeredPluginIds = [
      ...(withoutPluginTools ? [] : ["failed-tool", "fleet-tool"]),
      ...(providerOnly ? [providerPluginId] : []),
    ].toSorted();
    await withOpenClawTestState(
      {
        env: {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_TEST_INSPECTED_SEARCH_KEY: "",
          OPENCLAW_TEST_SUPPLEMENTAL_SEARCH_KEY: "synthetic-search-key",
        },
      },
      async (state) => {
        const pendingPluginId = variant === "tools" && !fails ? "pending-tool" : undefined;
        const migrationReason = "Package convergence must wait for the updating parent.";
        if (pendingPluginId) {
          vi.spyOn(pluginMigrations, "readPluginStateMigrationReadinessAsync").mockResolvedValue([
            {
              pluginId: pendingPluginId,
              reason: migrationReason,
              command: "openclaw update repair",
              requiresStateMigration: true,
            },
          ]);
        }
        const events = state.path("doctor-tool-events.jsonl");
        const unexpectedProbe = state.path("requester-server-probed");
        const ids = [
          ...(providerFirst ? [providerPluginId] : []),
          "fleet-tool",
          "failed-tool",
          "excluded-tool",
          ...(pendingPluginId ? [pendingPluginId] : []),
          ...(providerOnly && !providerFirst ? [providerPluginId] : []),
        ];
        const paths = ids.map((id) => {
          const root = state.path("plugins", id);
          fs.mkdirSync(root, { recursive: true });
          const writeJson = (name: string, value: unknown) =>
            fs.writeFileSync(path.join(root, name), JSON.stringify(value));
          writeJson("package.json", {
            name: id,
            version: "1.0.0",
            openclaw: { extensions: ["./index.cjs"] },
          });
          writeJson("openclaw.plugin.json", {
            id,
            contracts: {
              ...(id !== providerPluginId
                ? { tools: [id === "fleet-tool" ? toolName : id.replaceAll("-", "_")] }
                : {}),
              ...((id === providerPluginId && variant !== "legacy-provider-collision") ||
              (id === "fleet-tool" && duplicateProvider)
                ? { webSearchProviders: ["fixture-search"] }
                : {}),
            },
            configSchema: { type: "object", additionalProperties: false },
          });
          fs.writeFileSync(
            path.join(root, "index.cjs"),
            `
const fs = require("node:fs");
const file = ${JSON.stringify(events)};
const id = ${JSON.stringify(id)};
if (id === "excluded-tool") throw new Error("excluded owner must remain cold");
const event = (kind, details = {}) => fs.appendFileSync(file, JSON.stringify({id, kind, ...details}) + "\\n");
module.exports = { id, register(api) {
  const prior = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse) : [];
  event("register");
  api.lifecycle.onDispose(() => {
    event("dispose");
    if (${variant === "cleanup-errors"} && id !== "failed-tool") throw new Error(id + " cleanup unavailable");
  });
  if (prior.some(row => row.id === id && row.kind === "register")) throw new Error("repeated fleet registration");
  if (id === "failed-tool") throw new Error("fixture registration unavailable");
  if (id === ${JSON.stringify(providerPluginId)} || ${duplicateProvider}) {
    api.registerWebSearchProvider({
      id: "fixture-search", label: "Search fixture", hint: "Synthetic search",
      envVars: [id === ${JSON.stringify(providerPluginId)} ? "OPENCLAW_TEST_SUPPLEMENTAL_SEARCH_KEY" : "OPENCLAW_TEST_INSPECTED_SEARCH_KEY"],
      placeholder: "", signupUrl: "https://example.com", credentialPath: "",
      getCredentialValue() {}, setCredentialValue() {},
      createTool() { throw new Error("Schema inspection must not execute search providers"); }
    });
  }
  if (id === ${JSON.stringify(providerPluginId)}) return;
  api.registerTool(context => {
    event("factory", {agentId: context.agentId, workspaceDir: context.workspaceDir});
    return { name: ${JSON.stringify(toolName)}, label: "Fleet fixture", description: "Synthetic fleet tool",
      parameters: {type: "array", items: {type: "string"}},
      execute: async () => ({content: [{type: "text", text: "unused"}]}) };
  }, {name: ${JSON.stringify(toolName)}});
} };
`,
          );
          return root;
        });
        const inspectedAgent = (id: string) => ({
          workspace: state.path(id),
          tools: {
            allow: withoutPluginTools
              ? ["web_search", "requester__*"]
              : [
                  toolName,
                  "failed_tool",
                  "requester__*",
                  ...(pendingPluginId ? ["pending_tool"] : []),
                ],
          },
        });
        const cfg: OpenClawConfig = {
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "alpha" }, model: "fixture/local" },
            entries: {
              alpha: inspectedAgent("alpha"),
              beta: inspectedAgent("beta"),
              excluded: { workspace: state.path("excluded"), tools: { deny: ["group:plugins"] } },
            },
          },
          ...configFor("fixture", "http://127.0.0.1:1/v1", {
            api: "openai-completions",
            models: [
              modelDefinition("local", {
                name: "Local fixture",
                reasoning: false,
                contextWindow: 128000,
              }),
            ],
          }),
          plugins: { allow: ids, load: { paths }, slots: { memory: "none" } },
          mcp: {
            servers: {
              requester: {
                command: process.execPath,
                args: [
                  "-e",
                  `require("node:fs").writeFileSync(${JSON.stringify(unexpectedProbe)}, "probed"); process.exit(1);`,
                ],
              },
            },
          },
        };
        const check = CORE_HEALTH_CHECKS.find(
          (entry) => entry.id === "core/doctor/runtime-tool-schemas",
        );
        expect(check).toBeDefined();
        const caller = createMcpProofPluginRegistry();
        const resolveRequester = vi.fn(() => {
          throw new Error("Doctor has no authenticated requester");
        });
        caller.apiFor("requester-owner").registerMcpServerConnectionResolver({
          serverName: "requester",
          resolve: resolveRequester,
        });
        const detectorFailure = new Error("fixture detector failed after tool inspection");
        const rejectColdRead = vi.fn(() => {
          throw new Error("cold plugin metadata read after inspection preparation");
        });
        const observedCaches = new Set<PluginCache>();
        const deferredDisposals: Array<() => Promise<void>> = [];
        const metadataAliveDuringRelease: boolean[] = [];
        const deferralFailure = new Error("caller refused inspection disposal");
        const createScope = doctorMetadata.createDoctorPluginMetadataSnapshotScope;
        vi.spyOn(doctorMetadata, "createDoctorPluginMetadataSnapshotScope").mockImplementation(
          (params) => {
            const scope = createScope(params);
            return {
              ...scope,
              run: (selection, operation) =>
                scope.run(selection, () => {
                  observedCaches.add(getPluginCache());
                  return operation();
                }),
            };
          },
        );
        const acquireInspection = pluginTools.acquirePluginToolInspectionRegistry;
        const loadMcpConfig = mcpConfig.loadSessionMcpConfig;
        vi.spyOn(pluginTools, "acquirePluginToolInspectionRegistry").mockImplementation(
          async (params) => {
            const inspection = await acquireInspection(params);
            vi.spyOn(discovery, "discoverOpenClawPlugins").mockImplementation(rejectColdRead);
            vi.spyOn(manifests, "loadPluginManifestRegistryCore").mockImplementation(
              rejectColdRead,
            );
            if (fails) {
              vi.spyOn(mcpConfig, "loadSessionMcpConfig").mockImplementation((request) => {
                if (request.workspaceDir === state.path("beta")) {
                  throw detectorFailure;
                }
                return loadMcpConfig(request);
              });
            }
            const release = inspection.release;
            return {
              ...inspection,
              release: async () => {
                metadataAliveDuringRelease.push(
                  [...observedCaches].every(
                    (cache) => !getPluginCacheRetirementSignal(cache).aborted,
                  ),
                );
                await release();
              },
            };
          },
        );
        const operation = withPluginRuntimeRegistryScope(caller.registry, () =>
          check!.detect({
            mode,
            cfg,
            runtime: defaultRuntime,
            env: process.env,
            ...(deferred
              ? {
                  deferInspectionDisposal: (dispose: () => Promise<void>) => {
                    if (variant === "rejected-deferral") {
                      throw deferralFailure;
                    }
                    deferredDisposals.push(dispose);
                  },
                }
              : {}),
          }),
        );
        if (fails || variant === "rejected-deferral") {
          await expect(operation).rejects.toBe(fails ? detectorFailure : deferralFailure);
        } else {
          const findings = await operation;
          const expectFinding = (fields: Partial<HealthFinding>) =>
            expect(findings).toContainEqual(expect.objectContaining(fields));
          expectFinding({
            severity: "info",
            path: "mcp.servers.requester",
            requirement: "authenticated requester context",
            fixHint: "Verify this server from an authenticated agent turn.",
          });
          expect(findings.filter((finding) => finding.target === toolName)).toEqual(
            (withoutPluginTools || (collision && providerConfigured) ? [] : ["alpha", "beta"]).map(
              (agentId) =>
                expect.objectContaining({
                  message: expect.stringContaining(
                    `Agent ${agentId} tool ${toolName} from plugin fleet-tool`,
                  ),
                  path: "plugins.entries.fleet-tool",
                }),
            ),
          );
          if (!withoutPluginTools) {
            expectFinding({
              target: "failed-tool",
              message: expect.stringContaining("because registration failed"),
              requirement: expect.stringContaining("fixture registration unavailable"),
            });
          }
          if (pendingPluginId) {
            expect(findings.filter((finding) => finding.target === pendingPluginId)).toEqual([
              expect.objectContaining({
                severity: "warning",
                message:
                  "Plugin pending-tool tool schemas were not inspected because its data/settings upgrade is unfinished.",
                requirement: "plugin-state-migration",
                fixHint: expect.stringContaining('Run "openclaw update repair"'),
              }),
            ]);
          }
          if (variant === "cleanup-errors") {
            expectFinding({
              message: "Runtime tool schema inspection could not confirm plugin cleanup.",
              requirement: expect.stringContaining("Plugin tool inspection cleanup failed"),
            });
          }
        }
        if (variant === "deferred") {
          try {
            expect(deferredDisposals).toHaveLength(1);
            expect(observedCaches.size).toBeGreaterThan(0);
            for (const cache of observedCaches) {
              expect(getPluginCacheRetirementSignal(cache).aborted).toBe(false);
            }
          } finally {
            await Promise.all(deferredDisposals.map((dispose) => dispose()));
          }
        }
        expect(metadataAliveDuringRelease).toEqual([true]);
        for (const cache of observedCaches) {
          expect(getPluginCacheRetirementSignal(cache).aborted).toBe(true);
        }
        expect(rejectColdRead).not.toHaveBeenCalled();
        expect(resolveRequester).not.toHaveBeenCalled();
        expect(fs.existsSync(unexpectedProbe)).toBe(false);
        const observed = fs
          .readFileSync(events, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const eventIds = (kind: string) =>
          observed
            .filter((row) => row.kind === kind)
            .map((row) => row.id)
            .toSorted((left, right) => left.localeCompare(right));
        expect(eventIds("register")).toEqual(registeredPluginIds);
        expect(observed.filter((row) => row.kind === "factory")).toEqual(
          (withoutPluginTools ? [] : ["alpha", "beta"]).map((agentId) => ({
            id: "fleet-tool",
            kind: "factory",
            agentId,
            workspaceDir: state.path(agentId),
          })),
        );
        expect(eventIds("dispose")).toEqual(registeredPluginIds);
      },
    );
  },
);
