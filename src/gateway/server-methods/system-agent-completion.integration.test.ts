import fs from "node:fs/promises";
import { assert, expect, it, vi } from "vitest";
import { prepareResolvedToolCall } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.js";
import { extractToolResultText } from "../../agents/embedded-agent-tool-results.js";
import * as embeddedAgent from "../../agents/embedded-agent.js";
import {
  createToolDefinitionFromAgentTool,
  wrapToolDefinition,
} from "../../agents/sessions/tools/tool-definition-wrapper.js";
import { createOpenClawOnlyToolConstructionPlan } from "../../agents/test-helpers/tool-construction-plan.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { createSystemAgentTool } from "../../agents/tools/system-agent-tool.js";
import { getAtPath, parseConfigSetPath } from "../../cli/config-cli-path.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.js";
import { validateAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { prepareExecApprovalPresentation } from "../../infra/approval-presentation.js";
import { buildPendingApprovalView } from "../../infra/approval-view-model.js";
import { buildForwardedSystemAgentPendingPayload } from "../../infra/exec-approval-forwarder.messages.js";
import { escapeApprovalReviewJson } from "../../infra/exec-approval-text-sanitize.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import type { SecretRef } from "../../secrets/ref-contract.js";
import type {
  SystemAgentTurnDirective,
  SystemAgentTurnRunner,
} from "../../system-agent/agent-turn.js";
import { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import { parseSystemAgentOperation } from "../../system-agent/operations.js";
import { hashSystemAgentOperation } from "../../system-agent/operator-approval.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  createSystemAgentVerifiedInferenceTestFixture,
} from "../../system-agent/system-agent.test-helpers.js";
import {
  createSystemAgentTranscriptStore,
  readTranscriptTailAsync,
} from "../../system-agent/transcript-store.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { systemAgentApprovalHandlers } from "./system-agent-approvals.js";
import { persistSystemAgentEngineHistory } from "./system-agent-chat-turn.js";
import { systemAgentHandlers } from "./system-agent.js";

type ConfigChange = {
  initial: OpenClawConfig;
  path: string;
  command: string;
  savedKey?: SecretRef;
  expected?: unknown;
  outcome: "apply" | "deny" | "refuse" | "writer-reject";
  visible?: readonly string[];
  hidden?: readonly string[];
  guidance?: string;
  compactPreview?: boolean;
  forbiddenExecutionMarker?: string;
};
type ConfigApprovalCase = {
  name: string;
  build: (workspaceDir: string) => ConfigChange | Promise<ConfigChange>;
};

function configSet(
  path: string,
  value: unknown,
  initial: OpenClawConfig = {},
  options: Partial<Omit<ConfigChange, "path" | "command" | "initial">> = {},
): ConfigChange {
  return {
    initial,
    path,
    command: `config set ${path} ${JSON.stringify(value)}`,
    expected: value,
    outcome: "apply",
    ...options,
  };
}

function fixedCase(name: string, change: ConfigChange): ConfigApprovalCase {
  return { name, build: () => change };
}

function providerSetupTurn(ref: SecretRef, path: string): SystemAgentTurnRunner {
  return async ({ surface, session, operatorApprovalOnly }) => {
    const directiveRef: { current?: SystemAgentTurnDirective } = {};
    const tool = createSystemAgentTool({
      surface,
      operatorApprovalOnly,
      directiveRef,
      proposalRef: session.proposalRef,
    });
    const help = await tool.execute("help", {
      action: "configure_model_provider",
      provider: "fireworks",
    });
    expect(extractToolResultText(help)).toContain(path);
    await tool.execute("propose", { action: "config_set_ref", path, ref });
    return { text: `Review the saved key ${ref.id}.`, directive: directiveRef.current };
  };
}

const originalServer = {
  enabled: false,
  command: "/usr/bin/true",
  args: ["--token", "synthetic-original-credential"],
};
const reviewedServer = {
  ...originalServer,
  args: ["--token", "synthetic-argv-secret", "COMPLETE_COMMAND_END"],
  env: { TOKEN: "synthetic-env-secret" },
};
const longValue = "x".repeat(650) + "\u202E_COMPLETE_PROPOSAL_END";
const fileRef = { source: "file" as const, provider: "mounted", id: "/synthetic/original" };
const referenceConfig: OpenClawConfig = {
  gateway: { auth: { token: fileRef } },
  secrets: {
    providers: {
      mounted: { source: "file", path: "/synthetic/never-read.json" },
      single: { source: "file", path: "/synthetic/single-never-read", mode: "singleValue" },
    },
  },
};
const cases: ConfigApprovalCase[] = [
  ...(["apply", "deny"] as const).map((outcome) =>
    fixedCase(
      `long proposal: ${outcome}`,
      configSet(
        "messages.responsePrefix",
        longValue,
        {},
        {
          outcome,
          visible: [escapeApprovalReviewJson(JSON.stringify(longValue))],
          hidden: ["\u202E"],
          compactPreview: true,
        },
      ),
    ),
  ),
  ...(["mcp", "nodeHost.mcp"] as const).flatMap((root) => {
    const path = `${root}.servers.docs`;
    const mcp = { servers: { docs: originalServer } };
    const initial: OpenClawConfig = root === "mcp" ? { mcp } : { nodeHost: { mcp } };
    const hidden = ["synthetic-argv-secret", "synthetic-env-secret"];
    return [
      fixedCase(
        `${root}: complete command apply`,
        configSet(path, reviewedServer, initial, {
          visible: ["/usr/bin/true", "COMPLETE_COMMAND_END"],
          hidden,
        }),
      ),
      fixedCase(
        `${root}: complete command deny`,
        configSet(path, reviewedServer, initial, {
          outcome: "deny",
          visible: ["/usr/bin/true", "COMPLETE_COMMAND_END"],
          hidden,
        }),
      ),
      fixedCase(
        `${root}: complete argument replacement`,
        configSet(`${path}.args`, reviewedServer.args, initial, {
          visible: ['Current command: "/usr/bin/true"', "COMPLETE_COMMAND_END"],
          hidden,
        }),
      ),
      fixedCase(
        `${root}: indexed argument write`,
        configSet(`${path}.args[1]`, "synthetic-argv-secret", initial, {
          outcome: "refuse",
          guidance: "complete updated args list",
          hidden,
        }),
      ),
      fixedCase(`${root}: indexed argument removal`, {
        initial,
        path: `${path}.args`,
        command: `config unset ${path}.args[0]`,
        outcome: "refuse",
        guidance: "complete updated args list",
        hidden: ["synthetic-original-credential"],
      }),
      fixedCase(
        `${root}: malformed arguments reach the writer`,
        configSet(`${path}.args`, ["--token", "synthetic-argv-secret", null], initial, {
          outcome: "writer-reject",
          visible: ["<redacted>"],
          hidden,
        }),
      ),
      fixedCase(`${root}: JSON5 overwritten credentials`, {
        ...configSet(
          path,
          { enabled: false, command: "/usr/bin/true", args: ["--verbose"] },
          initial,
        ),
        command: `config set ${path} {enabled:false,command:"/usr/bin/true",args:["--token","synthetic-overwritten-secret"],args:["--verbose"]}`,
        visible: ["/usr/bin/true", "--verbose"],
        hidden: ["synthetic-overwritten-secret"],
      }),
      fixedCase(
        `${root}: literal environment key`,
        configSet(`${path}.env["TRACE:LABEL"]`, "visible-label", initial, {
          visible: ["TRACE:LABEL"],
          hidden: ["visible-label"],
        }),
      ),
      fixedCase(
        `${root}: credential-bearing target`,
        configSet(
          path,
          {
            ...reviewedServer,
            headers: { "Authorization: Bearer synthetic-header-secret": "synthetic-header-value" },
          },
          initial,
          {
            outcome: "refuse",
            guidance: "openclaw config set locally",
            hidden: ["synthetic-header-secret", "synthetic-header-value"],
          },
        ),
      ),
    ];
  }),
  ...(["apply", "deny", "replace-args", "partial-set", "partial-unset"] as const).map(
    (kind): ConfigApprovalCase => {
      const path = "models.providers.local.localService";
      const service = {
        command: "/usr/bin/true",
        args: ["--token", "synthetic-service-original"],
      };
      const initial: OpenClawConfig = {
        models: {
          providers: {
            local: { baseUrl: "http://127.0.0.1:9/v1", models: [], localService: service },
          },
        },
      };
      const next = {
        ...service,
        args: ["--token", "synthetic-service-secret", "COMPLETE_SERVICE_END"],
        env: { API_TOKEN: "synthetic-service-env" },
      };
      if (kind === "partial-unset") {
        return fixedCase(`local service: ${kind}`, {
          initial,
          path: `${path}.args`,
          command: `config unset ${path}.args[0]`,
          outcome: "refuse",
          guidance: "complete updated args list",
          hidden: ["synthetic-service-original"],
        });
      }
      return fixedCase(
        `local service: ${kind}`,
        configSet(
          kind === "partial-set"
            ? `${path}.args[1]`
            : kind === "replace-args"
              ? `${path}.args`
              : path,
          kind === "partial-set"
            ? "synthetic-service-secret"
            : kind === "replace-args"
              ? next.args
              : next,
          initial,
          {
            outcome: kind === "partial-set" ? "refuse" : kind === "deny" ? "deny" : "apply",
            guidance: kind === "partial-set" ? "complete updated args list" : undefined,
            visible: kind === "partial-set" ? undefined : ["/usr/bin/true", "COMPLETE_SERVICE_END"],
            hidden: ["synthetic-service-secret", "synthetic-service-env"],
          },
        ),
      );
    },
  ),
  ...(["codex", "CoDeX"] as const).flatMap((id) =>
    (["apply", "deny", "replace-args", "partial-set", "partial-unset", "string-args"] as const).map(
      (kind) => {
        const path = `plugins.entries.${id}.config.appServer`;
        const server = { command: "/usr/bin/true", args: ["--token", "synthetic-plugin-original"] };
        const initial: OpenClawConfig = {
          plugins: { entries: { [id]: { enabled: false, config: { appServer: server } } } },
        };
        const next = {
          ...server,
          args: ["--token", "synthetic-plugin-secret", "COMPLETE_PLUGIN_END"],
        };
        if (kind === "partial-unset") {
          return fixedCase(`Codex arguments (${id}): ${kind}`, {
            initial,
            path: `${path}.args`,
            command: `config unset ${path}.args[0]`,
            outcome: "refuse",
            guidance: "complete updated args list",
            hidden: ["synthetic-plugin-original"],
          });
        }
        const refused = kind === "partial-set" || kind === "string-args";
        return fixedCase(
          `Codex arguments (${id}): ${kind}`,
          configSet(
            kind === "partial-set"
              ? `${path}.args[1]`
              : kind === "replace-args" || kind === "string-args"
                ? `${path}.args`
                : path,
            kind === "partial-set"
              ? "synthetic-plugin-secret"
              : kind === "string-args"
                ? "--token synthetic-plugin-secret"
                : kind === "replace-args"
                  ? next.args
                  : next,
            initial,
            {
              outcome: refused ? "refuse" : kind === "deny" ? "deny" : "apply",
              guidance: refused ? "complete updated args list" : undefined,
              visible: refused ? undefined : ["/usr/bin/true", "COMPLETE_PLUGIN_END"],
              hidden: ["synthetic-plugin-secret"],
            },
          ),
        );
      },
    ),
  ),
  ...(["codex", "CoDeX"] as const).flatMap((id) =>
    (["apply", "deny", "set-ref", "partial-set", "partial-unset"] as const).map((kind) => {
      const path = `plugins.entries.${id}.config.appServer.authToken`;
      const original = { source: "env", provider: "default", id: "OCF_SYNTHETIC_REVIEW_B" };
      const next = { ...original, id: "OCF_SYNTHETIC_FLAG" };
      const initial: OpenClawConfig = {
        plugins: {
          entries: { [id]: { enabled: false, config: { appServer: { authToken: original } } } },
        },
      };
      if (kind === "partial-unset") {
        return fixedCase(`Codex SecretRef (${id}): ${kind}`, {
          initial,
          path,
          command: `config unset ${path}.id`,
          outcome: "refuse",
          guidance: "complete SecretRef",
          hidden: ["synthetic-env-value"],
        });
      }
      const change = configSet(
        kind === "partial-set" ? `${path}.id` : path,
        kind === "partial-set" ? next.id : next,
        initial,
        {
          outcome: kind === "partial-set" ? "refuse" : kind === "deny" ? "deny" : "apply",
          guidance: kind === "partial-set" ? "complete SecretRef" : undefined,
          visible: kind === "partial-set" ? undefined : [JSON.stringify(next)],
          hidden: ["synthetic-env-value"],
        },
      );
      return fixedCase(`Codex SecretRef (${id}): ${kind}`, {
        ...change,
        ...(kind === "set-ref" ? { command: `config set-ref ${path} env ${next.id}` } : {}),
      });
    }),
  ),
  fixedCase("malformed structured input reaches the writer", {
    ...configSet(
      "mcp.servers.docs",
      {},
      { mcp: { servers: { docs: originalServer } } },
      {
        outcome: "writer-reject",
        visible: ["<redacted>"],
        hidden: ["synthetic-malformed-secret"],
      },
    ),
    command:
      'config set mcp.servers.docs {enabled:false,args:["--token","synthetic-malformed-secret"]',
  }),
  fixedCase(
    "an explicit index into a missing provider record reaches the writer",
    configSet(
      "models.providers[0].apiKey",
      { source: "env", provider: "default", id: "SYNTHETIC_MISSING_PROVIDER_TOKEN" },
      {},
      {
        outcome: "writer-reject",
        visible: ["SYNTHETIC_MISSING_PROVIDER_TOKEN"],
      },
    ),
  ),
  fixedCase(
    "environment selectors remain bound to source configuration",
    configSet(
      "mcp.servers.docs",
      {
        enabled: false,
        command: "/usr/bin/true",
        args: ["${OCF_SYNTHETIC_FLAG:---token}", "synthetic-argv-secret"],
        env: { TOKEN: "prefix-${OCF_SYNTHETIC_REVIEW_B:-synthetic-fallback}" },
      },
      {},
      {
        visible: ["${OCF_SYNTHETIC_FLAG:-<redacted>}", "${OCF_SYNTHETIC_REVIEW_B:-<redacted>}"],
        hidden: ["synthetic-argv-secret", "synthetic-fallback", "synthetic-env-value"],
      },
    ),
  ),
  fixedCase(
    "credential-bearing URL",
    configSet(
      "mcp.servers.docs.url",
      "https://user:synthetic-url-secret@example.test/v1",
      { mcp: { servers: { docs: { enabled: false, url: "https://example.test/original" } } } },
      {
        visible: ["example.test/v1"],
        hidden: ["synthetic-url-secret"],
      },
    ),
  ),
  fixedCase(
    "edge-auth header identities",
    configSet(
      "gateway.remote.edgeAuth",
      { Authorization: "synthetic-edge-secret", "X-Trace-Id": "synthetic-trace-value" },
      {},
      {
        visible: ["Authorization", "X-Trace-Id"],
        hidden: ["synthetic-edge-secret", "synthetic-trace-value"],
      },
    ),
  ),
  fixedCase(
    "model sign-in keeps resolver creation on the Gateway host",
    configSet(
      "secrets.providers.fixture",
      { source: "exec", command: "/usr/bin/true", args: ["--synthetic-resolver"] },
      {},
      {
        outcome: "refuse",
        guidance: "configure model provider",
        hidden: ["secrets.providers.fixture", "/usr/bin/true", "--synthetic-resolver"],
      },
    ),
  ),
  fixedCase("model sign-in refuses a private resolver identity", {
    initial: {},
    path: "models.providers.fireworks.apiKey",
    savedKey: { source: "exec", provider: "vault", id: "providers/test/key" },
    command:
      "config set-ref models.providers.fireworks.apiKey exec providers/test/key provider vault",
    outcome: "refuse",
    guidance: "openclaw config set locally",
    hidden: ["providers/test/key"],
  }),
  ...(["env", "store", "existing"] as const).map((scenario) => {
    const existing = scenario === "existing";
    const source = scenario === "env" ? "env" : "store";
    const path = existing
      ? "models.providers.Fireworks.apiKey"
      : "models.providers.fireworks.apiKey";
    const ref: SecretRef = { source, provider: "default", id: "OCF_SYNTHETIC_REVIEW_B" };
    return fixedCase(`model sign-in reviews and saves a reference without the key (${scenario})`, {
      ...(source === "store" ? { savedKey: ref } : {}),
      ...configSet(
        path,
        ref,
        existing
          ? {
              models: {
                providers: { Fireworks: { baseUrl: "https://models.example.test/v1", models: [] } },
              },
            }
          : {},
        { visible: [path, JSON.stringify(ref)], hidden: ["synthetic-env-value"] },
      ),
      command: `config set-ref ${path} ${source} ${ref.id} provider ${ref.provider}`,
    });
  }),
  ...(["env", "store"] as const).map((source) => {
    const ref = { source, provider: "default", id: "SYNTHETIC_TOKEN" };
    return fixedCase(`${source} reference replacement`, {
      ...configSet("gateway.auth.token", ref, referenceConfig, { visible: [JSON.stringify(ref)] }),
      command: `config set-ref gateway.auth.token ${source} SYNTHETIC_TOKEN`,
    });
  }),
  fixedCase(
    "single-value file reference",
    configSet(
      "gateway.auth.token",
      { source: "file", provider: "single", id: "value" },
      referenceConfig,
      {
        visible: ['"source":"file"', '"provider":"single"', '"id":"value"'],
      },
    ),
  ),
  fixedCase(
    "private reference identity",
    configSet(
      "gateway.auth.token",
      { source: "file", provider: "mounted", id: "/synthetic/replacement" },
      referenceConfig,
      {
        outcome: "refuse",
        guidance: "openclaw config set locally",
        hidden: ["/synthetic/replacement"],
      },
    ),
  ),
  fixedCase("partial reference removal", {
    initial: referenceConfig,
    path: "gateway.auth.token",
    command: "config unset gateway.auth.token.id",
    outcome: "refuse",
    guidance: "complete SecretRef",
    hidden: [fileRef.id],
  }),
  fixedCase("private config target removal", {
    initial: referenceConfig,
    path: "secrets.providers.mounted",
    command: "config unset secrets.providers.mounted",
    outcome: "refuse",
    guidance: "openclaw config unset locally",
    hidden: ["secrets.providers.mounted"],
  }),
  fixedCase("egress proxy host list removal", {
    initial: {
      secrets: { egressProxy: { enabled: false, allowedHosts: ["api.example.com"] } },
    },
    path: "secrets.egressProxy.allowedHosts",
    command: "config unset secrets.egressProxy.allowedHosts",
    outcome: "apply",
    visible: ["remove config secrets.egressProxy.allowedHosts"],
  }),
  fixedCase(
    "egress proxy host with credentials",
    configSet(
      "secrets.egressProxy.allowedHosts",
      ["synthuser:synthpass@proxy.example.com"],
      {},
      {
        outcome: "refuse",
        guidance: "openclaw config set locally",
        hidden: ["synthuser", "synthpass"],
      },
    ),
  ),
  fixedCase("literal target removal", {
    initial: { mcp: { servers: { "docs\u202Ecopy": originalServer } } },
    path: 'mcp.servers["docs\u202Ecopy"]',
    command: 'config unset mcp.servers["docs\u202Ecopy"]',
    outcome: "apply",
    visible: ["\\u202e"],
    hidden: ["\u202E"],
  }),
  ...(["apply", "deny", "partial-set", "partial-unset", "writer-reject"] as const).map(
    (kind): ConfigApprovalCase => ({
      name: `install policy: ${kind}`,
      build: async (workspaceDir) => {
        const command = `${workspaceDir}/synthetic-disabled-install-policy.sh`;
        const marker = `${command}.invoked`;
        await fs.writeFile(command, '#!/bin/sh\n: > "$0.invoked"\nexit 0\n', { mode: 0o700 });
        const initial: OpenClawConfig = {
          security: {
            installPolicy: {
              enabled: false,
              exec: { source: "exec", command, args: ["--token", "synthetic-policy-original"] },
            },
          },
        };
        const path = "security.installPolicy.exec.args";
        const args = ["--token", "synthetic-policy-secret", "COMPLETE_POLICY_END"];
        if (kind === "partial-unset") {
          return {
            initial,
            path,
            command: `config unset ${path}[0]`,
            outcome: "refuse",
            guidance: "complete updated args list",
            forbiddenExecutionMarker: marker,
          };
        }
        return configSet(
          kind === "partial-set" ? `${path}[1]` : path,
          kind === "partial-set"
            ? "synthetic-policy-secret"
            : kind === "writer-reject"
              ? [...args, null]
              : args,
          initial,
          {
            outcome: kind === "partial-set" ? "refuse" : kind,
            guidance: kind === "partial-set" ? "complete updated args list" : undefined,
            visible:
              kind === "apply" || kind === "deny" ? [command, "COMPLETE_POLICY_END"] : undefined,
            hidden: ["synthetic-policy-secret"],
            forbiddenExecutionMarker: marker,
          },
        );
      },
    }),
  ),
];

const agents: OpenClawConfig["agents"] = {
  defaults: {
    model: "openai/gpt-5.5",
    models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
  },
};

it.each(["before", "after", "conflict", "json-conflict", "schema-ref", "schema-field"])(
  "model sign-in keeps a private reference out of the transcript on %s",
  async (order) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
      const config = { agents };
      await fixture.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await createSystemAgentPluginMetadataTestSnapshot(config).run(async () => {
        const snapshot = await readConfigFileSnapshot();
        const inference = await createSystemAgentVerifiedInferenceTestFixture(config, snapshot);
        const ref = { source: "exec", provider: "vault", id: "providers/test/key" };
        const conflict = order.endsWith("conflict");
        const rejected = order.startsWith("schema-");
        const path = "models.providers.fireworks.apiKey";
        const first = { source: "store", provider: "default", id: "SAVED_KEY" } as const;
        const engine = new SystemAgentChatEngine({
          surface: "gateway",
          verifiedInference: inference.binding,
        });
        const runner = vi
          .spyOn(embeddedAgent, "runEmbeddedAgent")
          .mockImplementationOnce(async (params) => {
            assert(params.systemAgentTool);
            const tool = wrapToolDefinition(
              createToolDefinitionFromAgentTool(createSystemAgentTool(params.systemAgentTool)),
            );
            const propose = async () => {
              const prepared = prepareResolvedToolCall(tool, {
                type: "toolCall",
                name: tool.name,
                id: "key",
                arguments:
                  order === "json-conflict"
                    ? { action: "config_set", path, value: JSON.stringify(ref) }
                    : {
                        action: "config_set_ref",
                        path,
                        ref: order === "schema-ref" ? { ...ref, source: "env" } : ref,
                        ...(order === "schema-field" ? { sha256: "invalid" } : {}),
                      },
              });
              if (rejected) {
                expect(prepared).toMatchObject({
                  kind: "immediate",
                  isError: true,
                  errorKind: "argument-validation",
                });
                return;
              }
              assert(prepared.kind === "prepared");
              await tool.execute("key", prepared.args);
            };
            const other = () =>
              tool.execute(
                "other",
                conflict
                  ? { action: "config_set_ref", path, ref: first }
                  : { action: "manage_model_accounts" },
              );
            const calls = order === "before" ? [propose, other] : [other, propose];
            for (const run of rejected ? [propose] : calls) {
              await run();
            }
            return { meta: { durationMs: 1, finalAssistantVisibleText: `I'll use ${ref.id}.` } };
          });
        try {
          const message = "Help me connect Fireworks and show my accounts";
          const reply = await engine.handle(message);
          await persistSystemAgentEngineHistory(engine, 0, createSystemAgentTranscriptStore());
          const turns = await readTranscriptTailAsync(10);
          expect(turns.map((turn) => turn.text)).toEqual(
            expect.arrayContaining([message, reply.text]),
          );
          expect(JSON.stringify([turns, reply, engine.historySince(0)])).not.toContain(ref.id);
          expect(reply.text).toContain("configure model provider");
          if (conflict) {
            const operation = { kind: "config-set-ref", path, ...first } as const;
            expect(reply.question?.question).toContain(JSON.stringify(first));
            expect(engine.getPendingOperatorProposal()).toMatchObject({
              operation,
              hash: hashSystemAgentOperation(operation),
            });
            runner.mockResolvedValueOnce({
              meta: {
                durationMs: 1,
                finalAssistantVisibleText: "The first change is still pending.",
              },
            });
            expect((await engine.handle("what is pending?")).text).toContain(
              "The first change is still pending.",
            );
          } else {
            expect(reply.handoff).toEqual(rejected ? undefined : { kind: "model-accounts" });
            expect(reply.question).toBeUndefined();
            expect(engine.getPendingOperatorProposal()).toBeNull();
          }
          expect((await readConfigFileSnapshot()).hash).toBe(snapshot.hash);
        } finally {
          runner.mockRestore();
          await engine.dispose();
        }
      }, config);
    });
  },
);

it.for(cases)("preserves approval and completion ownership: $name", async (scenario, test) => {
  await withEnvAsync(
    { OCF_SYNTHETIC_FLAG: "--token", OCF_SYNTHETIC_REVIEW_B: "synthetic-env-value" },
    () =>
      withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
        const change = await scenario.build(fixture.workspaceDir);
        const config: OpenClawConfig = {
          agents,
          tools: { profile: "full", allow: ["openclaw"], openclaw: { autoApproveChanges: false } },
          ...change.initial,
        };
        await fixture.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        const sessionKey = "agent:main:approved-result";
        const sessionId = "approved-result-caller";
        replaceSessionEntrySync({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
        const operator = createTestOperatorAuthority({
          profileId: GATEWAY_OWNER_PROFILE_ID,
          scopes: ["operator.admin"],
        });
        const admission = prepareSystemAgentRunAdmission(
          config,
          "approved-result-run",
          "main",
          "approved-result-test",
          undefined,
          operator,
        );
        const manager = createTestApprovalManager<SystemAgentApprovalRequestPayload>(test, {
          approvalKind: "system-agent",
          resolveAllowedDecisions: (request) => request.allowedDecisions,
          validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
        });
        const metadata = createSystemAgentPluginMetadataTestSnapshot(config);
        const metadataSnapshot = metadata.bindForConfig(config, fixture.workspaceDir);
        if (parseConfigSetPath(change.path)[2]?.toLowerCase() === "codex") {
          expect(
            metadataSnapshot.manifestRegistry.plugins.find((plugin) => plugin.id === "codex")
              ?.configContracts?.argvPaths,
          ).toContainEqual({ path: "appServer.args", normalization: "trim-drop-empty" });
        }
        await metadata.run(async () => {
          const snapshot = await readConfigFileSnapshot();
          const inference = await createSystemAgentVerifiedInferenceTestFixture(config, snapshot);
          const engine = new SystemAgentChatEngine({
            surface: "gateway",
            operatorApprovalOnly: true,
            verifiedInference: inference.binding,
            ...(change.savedKey
              ? { runAgentTurn: providerSetupTurn(change.savedKey, change.path) }
              : {}),
          });
          const context = createContext(
            [
              [
                "openclaw.chat",
                "operator.admin",
                "system-agent",
                (options) =>
                  withPluginMetadataSnapshotScope(
                    metadataSnapshot,
                    () => systemAgentHandlers["openclaw.chat"]!(options),
                    { config, trustConfigIdentity: true },
                  ),
              ],
            ],
            () => config,
          );
          context.resolveGatewayContext = () => context;
          context.systemAgentSessions = new Map([
            [
              "approved-result",
              {
                engine,
                welcome: "Welcome",
                lastUsedAt: 1,
                ownerKey: JSON.stringify(["main", sessionKey]),
              },
            ],
          ]);
          context.systemAgentApprovalManager = manager;
          context.hasExecApprovalClients = () => true;
          const requested = createDeferred();
          const resolved = vi.fn();
          let applied = false;
          context.broadcast = (event, payload) => {
            if (event === "openclaw.approval.requested") {
              requested.resolve();
            }
            if (event === "openclaw.approval.resolved") {
              resolved(payload);
            }
            if (
              event === "openclaw.approval.resolved" &&
              expect.objectContaining({ applicationStatus: "applied" }).asymmetricMatch(payload)
            ) {
              applied = true;
              admission.close();
            }
          };
          try {
            await withPluginRuntimeGatewayContextResolver(
              () => context,
              async () => {
                const caller = createAdmittedGatewayToolCallerIdentity({
                  admittedRunContext: await admission.admit("embedded"),
                  agentId: "main",
                  sessionKey,
                });
                await withGatewayToolCallerIdentity(caller, async () => {
                  const tools = await createOpenClawCodingToolsInternalAsync({
                    config,
                    agentId: "main",
                    sessionKey,
                    sessionId,
                    workspaceDir: fixture.workspaceDir,
                    senderIsOwner: true,
                    pluginExecutionAuthority: operator,
                    toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
                  });
                  const tool = tools.find((entry) => entry.name === "openclaw");
                  assert(tool);
                  const readValue = async () =>
                    getAtPath(
                      JSON.parse(await fs.readFile(fixture.configPath, "utf8")),
                      parseConfigSetPath(change.path),
                    ).value;
                  const original = await readValue();
                  const operation = parseSystemAgentOperation(change.command);
                  const proposalHash = hashSystemAgentOperation(operation);
                  const pending = tool.execute("approve-config-change", {
                    message: change.savedKey
                      ? "Help me set up Fireworks with my saved key"
                      : change.command,
                    sessionId: "approved-result",
                  });
                  try {
                    if (change.outcome === "refuse") {
                      const result = await withinTest(
                        awaitGateBeforeSettlement(
                          pending,
                          requested.promise,
                          "unreviewable change published an approval",
                        ),
                        test.signal,
                      );
                      expect(result.details).toMatchObject({
                        reply: expect.stringContaining(change.guidance ?? "No change was made"),
                      });
                      if (change.savedKey) {
                        const turns = await readTranscriptTailAsync(30);
                        expect(turns.map((turn) => turn.text)).toEqual(
                          expect.arrayContaining([
                            "Help me set up Fireworks with my saved key",
                            expect.stringContaining("configure model provider"),
                          ]),
                        );
                        expect(JSON.stringify(turns)).not.toContain(change.savedKey.id);
                        expect(engine.getPendingOperatorProposal()).toBeNull();
                      }
                      for (const secret of change.hidden ?? []) {
                        expect(JSON.stringify(result)).not.toContain(secret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(secret);
                      }
                      expect(await manager.listPendingRecords()).toEqual([]);
                      expect(applied).toBe(false);
                      expect(await readValue()).toEqual(original);
                      return;
                    }
                    await withinTest(
                      awaitGateBeforeSettlement(
                        requested.promise,
                        pending,
                        "human approval was not requested",
                      ),
                      test.signal,
                    );
                    const [record] = await manager.listPendingRecords();
                    assert(record);
                    expect(record.request.proposalHash).toBe(proposalHash);
                    for (const text of change.visible ?? []) {
                      expect(record.request.description).toContain(text);
                    }
                    for (const secret of change.hidden ?? []) {
                      expect(record.request.description).not.toContain(secret);
                      expect(JSON.stringify(engine.historySince(0))).not.toContain(secret);
                    }
                    const respond = vi.fn();
                    await systemAgentApprovalHandlers["openclaw.approval.list"]!({
                      req: { type: "req", id: "review", method: "openclaw.approval.list" },
                      params: {},
                      respond,
                      client: createOperatorClient({
                        profileId: GATEWAY_OWNER_PROFILE_ID,
                        scopes: ["operator.admin"],
                      }),
                      context,
                      isWebchatConnect: () => false,
                    });
                    expect(respond.mock.calls[0]?.[1]).toEqual(
                      expect.arrayContaining([
                        expect.objectContaining({
                          id: record.id,
                          request: expect.objectContaining({
                            proposalHash,
                            description: record.request.description,
                          }),
                        }),
                      ]),
                    );
                    const requestEvent = {
                      approvalKind: "system-agent" as const,
                      id: record.id,
                      request: record.request,
                      createdAtMs: record.createdAtMs,
                      expiresAtMs: record.expiresAtMs,
                    };
                    expect(buildPendingApprovalView(requestEvent)).toMatchObject({
                      operationSummary: record.request.description,
                      actions: [
                        expect.objectContaining({ decision: "allow-once" }),
                        expect.objectContaining({ decision: "deny" }),
                      ],
                    });
                    expect(
                      buildForwardedSystemAgentPendingPayload({
                        cfg: config,
                        request: requestEvent,
                        target: { channel: "telegram", to: "synthetic-reviewer" },
                        nowMs: record.createdAtMs,
                      }).text,
                    ).toContain(record.request.description);
                    if (change.compactPreview) {
                      expect(
                        prepareExecApprovalPresentation(
                          "system-agent",
                          record.request,
                          record.request.allowedDecisions,
                        ),
                      ).toMatchObject({
                        kind: "system-agent",
                        proposalHash,
                        description: expect.stringMatching(
                          /… \[truncated; review full request\]$/u,
                        ),
                      });
                    }
                    expect(await readValue()).toEqual(original);
                    await manager.resolve(
                      record.id,
                      change.outcome === "deny" ? "deny" : "allow-once",
                      "human-operator",
                    );
                    const result = await withinTest(pending, test.signal);
                    expect(applied, JSON.stringify(result)).toBe(change.outcome === "apply");
                    expect(await readValue()).toEqual(
                      change.outcome === "apply" ? change.expected : original,
                    );
                    if (change.initial.models?.providers?.Fireworks) {
                      const saved = JSON.parse(await fs.readFile(fixture.configPath, "utf8"));
                      expect(saved.models.providers).toEqual({
                        Fireworks: {
                          ...change.initial.models.providers.Fireworks,
                          apiKey: change.expected,
                        },
                      });
                    }
                    if (change.outcome === "writer-reject") {
                      expect(result.details).toMatchObject({
                        reply: expect.stringContaining("Config validation failed"),
                      });
                      expect(resolved).toHaveBeenCalledWith(
                        expect.objectContaining({
                          decision: "allow-once",
                          applicationStatus: "not-applied",
                        }),
                      );
                    }
                    if (change.outcome === "apply") {
                      expect(result.details).toMatchObject({
                        reply: expect.stringContaining(
                          `done: ${operation.kind === "config-unset" ? "config.unset" : "config.set"}`,
                        ),
                      });
                    }
                  } finally {
                    for (const record of await manager.listPendingRecords()) {
                      await manager.resolve(record.id, "deny", "test-cleanup");
                    }
                    await manager.drain();
                    await Promise.allSettled([pending]);
                    if (change.forbiddenExecutionMarker) {
                      await expect(fs.stat(change.forbiddenExecutionMarker)).rejects.toMatchObject({
                        code: "ENOENT",
                      });
                    }
                  }
                });
              },
            );
          } finally {
            admission.close();
            await engine.dispose();
          }
        }, config);
      }),
  );
});
