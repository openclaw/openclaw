import fs from "node:fs/promises";
import { assert, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { getAtPath, parseConfigSetPath } from "../../cli/config-cli-path.js";
import { runConfigSet, runConfigUnset } from "../../cli/config-cli.js";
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
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import type { SecretInput, SecretRef } from "../../secrets/ref-contract.js";
import { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import { parseSystemAgentOperation } from "../../system-agent/operations.js";
import { hashSystemAgentOperation } from "../../system-agent/operator-approval.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  createSystemAgentVerifiedInferenceTestFixture,
} from "../../system-agent/system-agent.test-helpers.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { systemAgentApprovalHandlers } from "./system-agent-approvals.js";
import { systemAgentHandlers } from "./system-agent.js";

type ReferenceChange = {
  root: "gateway.auth.token" | "gateway.remote.token";
  initial: SecretRef;
  field?: keyof SecretRef;
  value: SecretInput | { source: "env"; id: string; extra: string };
  unavailable: boolean;
  invalid?: boolean;
  unset?: boolean;
};
const fileRef: SecretRef = { source: "file", provider: "mounted", id: "/synthetic/original" };
const execRef: SecretRef = { source: "exec", provider: "vault", id: "synthetic/original" };
const referenceChanges: Record<string, ReferenceChange> = {
  "malformed env reference": {
    root: "gateway.auth.token",
    initial: fileRef,
    value: { source: "env", id: "SYNTHETIC_TOKEN", extra: "synthetic-reference-secret" },
    unavailable: false,
    invalid: true,
  },
  "file reference provider removal": {
    root: "gateway.auth.token",
    initial: fileRef,
    field: "provider",
    value: "",
    unavailable: true,
    unset: true,
  },
  "file reference id": {
    root: "gateway.auth.token",
    initial: fileRef,
    field: "id",
    value: "/synthetic/replacement",
    unavailable: true,
  },
  "exec reference id": {
    root: "gateway.remote.token",
    initial: execRef,
    field: "id",
    value: "synthetic/replacement",
    unavailable: true,
  },
  "file reference provider": {
    root: "gateway.remote.token",
    initial: fileRef,
    field: "provider",
    value: "mounted-other",
    unavailable: true,
  },
  "exec reference source": {
    root: "gateway.auth.token",
    initial: { source: "exec", provider: "default", id: "SYNTHETIC_TOKEN" },
    field: "source",
    value: "env",
    unavailable: true,
  },
  "whole exec reference": {
    root: "gateway.auth.token",
    initial: fileRef,
    value: execRef,
    unavailable: true,
  },
  "whole env reference": {
    root: "gateway.auth.token",
    initial: fileRef,
    value: { source: "env", provider: "default", id: "SYNTHETIC_TOKEN" },
    unavailable: false,
  },
  "whole store reference": {
    root: "gateway.remote.token",
    initial: execRef,
    value: { source: "store", provider: "default", id: "SYNTHETIC_TOKEN" },
    unavailable: false,
  },
  "whole single-value reference": {
    root: "gateway.auth.token",
    initial: fileRef,
    value: { source: "file", provider: "single", id: "value" },
    unavailable: false,
  },
};

type EdgeAuthChange = { path: string; value: unknown; unavailable: boolean; denied?: boolean };
const pastedEdgeHeaders = { "Authorization: Bearer synthetic-edge-secret": "synthetic-edge-value" };
const safeEdgeHeaders = { Authorization: "synthetic-edge-value", "X-Trace-Id": "trace-value" };
const edgeAuthChanges: Record<string, EdgeAuthChange> = {
  "edge-auth space container": {
    path: "gateway.remote.edgeAuth",
    value: { "Bearer synthetic-space-secret": "synthetic-edge-value" },
    unavailable: true,
  },
  "edge-auth space remote": {
    path: "gateway.remote",
    value: { edgeAuth: { "Bearer synthetic-space-secret": "synthetic-edge-value" } },
    unavailable: true,
  },
  "edge-auth pasted container": {
    path: "gateway.remote.edgeAuth",
    value: pastedEdgeHeaders,
    unavailable: true,
  },
  "edge-auth pasted remote": {
    path: "gateway.remote",
    value: { edgeAuth: pastedEdgeHeaders },
    unavailable: true,
  },
  "edge-auth pasted bracket": {
    path: 'gateway.remote.edgeAuth["Authorization:synthetic-edge-secret"]',
    value: "synthetic-edge-value",
    unavailable: true,
  },
  "edge-auth allowed container": {
    path: "gateway.remote.edgeAuth",
    value: safeEdgeHeaders,
    unavailable: false,
  },
  "edge-auth allowed bracket": {
    path: 'gateway.remote.edgeAuth["X-Trace-Id"]',
    value: "synthetic-edge-value",
    unavailable: false,
  },
  "edge-auth denied container": {
    path: "gateway.remote.edgeAuth",
    value: safeEdgeHeaders,
    unavailable: false,
    denied: true,
  },
};

it.for([
  ...["mcp", "node", "policy"].flatMap((root) =>
    ["env", "store", "template", "nested-env"].map((kind) => `whole-argv ${root} ${kind}`),
  ),
  "path-embedding direct",
  "path-embedding auth",
  "path-embedding gateway",
  "rich-path direct",
  "rich-path auth",
  "rich-path gateway",
  "declared-field provider",
  "declared-field model",
  "declared-field provider-scalar",
  "declared-field model-scalar",
  "declared-field denied",
  "typed-env direct",
  "typed-env map",
  "typed-env entry",
  "typed-env denied",
  "typed-env safe",
  "colon-env mcp direct",
  "colon-env mcp map",
  "colon-env mcp server",
  "colon-env mcp denied",
  "colon-env mcp safe-colon",
  "colon-env node direct",
  "colon-env node map",
  "colon-env node server",
  "colon-env node denied",
  "colon-env node safe-colon",
  "url-shape provider array",
  "url-shape provider object",
  "url-shape provider safe",
  "url-shape provider credential",
  "url-shape provider denied",
  "url-shape mcp array",
  "url-shape mcp object",
  "url-shape mcp safe",
  "url-shape mcp credential",
  "url-shape mcp denied",
  "url-shape node array",
  "url-shape node object",
  "url-shape node safe",
  "url-shape node credential",
  "url-shape node denied",
  "raw-json5 mcp duplicate",
  "raw-json5 mcp denied",
  "raw-json5 mcp comments",
  "raw-json5 node duplicate",
  "raw-json5 node denied",
  "raw-json5 node comments",
  "raw-env mcp tab-direct",
  "raw-env mcp tab-map",
  "raw-env mcp tab-server",
  "raw-env mcp space-direct",
  "raw-env mcp space-map",
  "raw-env mcp space-server",
  "raw-env mcp denied",
  "raw-env mcp safe",
  "raw-env node tab-direct",
  "raw-env node tab-map",
  "raw-env node tab-server",
  "raw-env node space-direct",
  "raw-env node space-map",
  "raw-env node space-server",
  "raw-env node denied",
  "raw-env node safe",
  "raw-unset mcp indexed",
  "raw-unset mcp denied",
  "raw-unset mcp whole",
  "raw-unset mcp unrelated",
  "raw-unset mcp replacement",
  "raw-unset node indexed",
  "raw-unset node denied",
  "raw-unset node whole",
  "raw-unset node unrelated",
  "raw-unset node replacement",
  "raw-unset policy indexed",
  "raw-unset policy denied",
  "raw-unset policy whole",
  "raw-unset policy unrelated",
  "raw-unset policy replacement",
  "structured mcp brace",
  "structured mcp bracket",
  "structured mcp denied",
  "structured mcp object",
  "structured mcp comments",
  "structured node brace",
  "structured node bracket",
  "structured node denied",
  "structured node object",
  "structured node comments",
  "structured policy brace",
  "structured policy bracket",
  "structured policy denied",
  "structured policy object",
  "structured policy comments",
  "structured string plain",
  "structured string denied",
  "structured union plain",
  "structured union denied",
  "shape mcp direct",
  "shape mcp nested",
  "shape mcp denied",
  "shape mcp valid",
  "shape node direct",
  "shape node nested",
  "shape node denied",
  "shape node valid",
  "shape policy direct",
  "shape policy nested",
  "shape policy denied",
  "shape policy valid",
  "path-identity unset-allow",
  "path-identity unset-deny",
  "path-identity unset-safe-allow",
  "path-identity unset-safe-deny",
  "path-identity unset-control-allow",
  "path-identity get-opaque",
  "path-identity schema-opaque",
  "path-identity get-provider",
  "path-identity schema-provider",
  "path-identity get-known",
  "path-identity schema-known",
  "path-identity schema-root",
  "long text",
  "denied long text",
  "mixed config",
  "node-host mixed config",
  "mixed template config",
  "node-host mixed template config",
  "template flag config",
  "node-host template flag config",
  "indexed args",
  "node-host indexed args",
  "malformed args",
  "node-host malformed args",
  "malformed server",
  "node-host malformed server",
  "embedded env container",
  "embedded env server",
  "embedded header container",
  "embedded header server",
  "node-host embedded env container",
  "node-host embedded env server",
  "node-host embedded header container",
  "node-host embedded header server",
  "embedded colon header container",
  "embedded colon header server",
  "node-host embedded colon header container",
  "node-host embedded colon header server",
  "malformed scalar argv",
  "node-host malformed scalar argv",
  "install-policy malformed scalar argv",
  "install-policy direct argv",
  "install-policy nested exec",
  "install-policy invalid argv",
  "install-policy scalar argv",
  "install-policy denied argv",
  ...Object.keys(edgeAuthChanges),
  ...Object.keys(referenceChanges),
])("preserves approval and completion ownership for a %s change", async (scenario, test) => {
  await withEnvAsync(
    {
      OCF_663_SYNTHETIC_ARGV_REF: "synthetic-not-an-array",
      OCF_SYNTHETIC_REVIEW_A: "synthetic-env-value-a",
      OCF_SYNTHETIC_REVIEW_B: "synthetic-env-value-b",
      OCF_SYNTHETIC_FLAG: "--token",
    },
    () =>
      withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
        const config: OpenClawConfig = {
          agents: {
            defaults: {
              model: "openai/gpt-5.5",
              models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
            },
          },
          tools: { profile: "full", allow: ["openclaw"], openclaw: { autoApproveChanges: false } },
        };
        const reference = Object.hasOwn(referenceChanges, scenario)
          ? referenceChanges[scenario]
          : undefined;
        const edgeAuth = Object.hasOwn(edgeAuthChanges, scenario)
          ? edgeAuthChanges[scenario]
          : undefined;
        const pathIdentity = scenario.startsWith("path-identity ");
        const pathKind = pathIdentity ? scenario.split(" ")[1] : undefined;
        const pathSecret = "opaque-read-identity";
        const pathUnset = pathKind?.startsWith("unset-") ?? false;
        const pathHiddenUnset = pathKind === "unset-allow" || pathKind === "unset-deny";
        const pathControlUnset = pathKind === "unset-control-allow";
        const pathDenied = pathKind?.endsWith("deny") ?? false;
        const pathProtectedRead = pathKind?.endsWith("opaque") || pathKind?.endsWith("provider");
        const pathTarget = pathUnset
          ? pathHiddenUnset
            ? "secrets.providers.vault"
            : pathControlUnset
              ? `mcp.servers[${JSON.stringify("docs\u202Ecopy")}]`
              : "mcp.servers.docs.env.SAFE_LABEL"
          : pathKind?.endsWith("opaque")
            ? `gateway.auth.token[${JSON.stringify(pathSecret)}]`
            : pathKind?.endsWith("provider")
              ? `secrets.providers.${pathSecret}`
              : "gateway.port";
        const pathCommand = pathUnset
          ? `config unset ${pathTarget}`
          : pathKind === "schema-root"
            ? "config schema ."
            : `${pathKind?.startsWith("schema-") ? "config schema" : "config get"} ${pathTarget}`;
        const shapeCase = scenario.startsWith("shape ");
        const structuredCase = scenario.startsWith("structured ") || shapeCase;
        const [, structuredRoot, structuredKind] = structuredCase ? scenario.split(" ") : [];
        const structuredString = structuredRoot === "string" || structuredRoot === "union";
        const structuredInvalid =
          structuredCase &&
          !structuredString &&
          (shapeCase
            ? structuredKind !== "valid"
            : !["object", "comments"].includes(structuredKind ?? ""));
        const structuredDenied = structuredKind === "denied";
        const structuredSecret = "synthetic-structured-value-secret";
        const structuredPath =
          shapeCase && structuredKind === "nested"
            ? structuredRoot === "policy"
              ? "security.installPolicy"
              : `${structuredRoot === "node" ? "nodeHost.mcp" : "mcp"}.servers`
            : structuredRoot === "string"
              ? "messages.responsePrefix"
              : structuredRoot === "union"
                ? "messages.usageTemplate"
                : structuredRoot === "policy"
                  ? "security.installPolicy.exec"
                  : `${structuredRoot === "node" ? "nodeHost.mcp" : "mcp"}.servers.docs`;
        const rawCase = scenario.startsWith("raw-");
        const [rawFamily, rawRoot, rawKind] = rawCase ? scenario.split(" ") : [];
        const rawJson = rawFamily === "raw-json5";
        const rawSpace = rawFamily === "raw-env";
        const rawUnset = rawFamily === "raw-unset";
        const rawDenied = rawKind === "denied";
        const rawSpaceSafe = rawSpace && rawKind === "safe";
        const rawDirect = rawSpace && (rawKind?.endsWith("direct") ?? false);
        const rawIndexedUnset = rawUnset && (rawKind === "indexed" || rawDenied);
        const rawBase =
          rawRoot === "policy"
            ? "security.installPolicy.exec"
            : `${rawRoot === "node" ? "nodeHost.mcp" : "mcp"}.servers.docs`;
        const rawJsonSecret = "synthetic-overwritten-json5-secret";
        const rawSpaceSecret = "synthetic-whitespace-env-secret";
        const rawUnsetSecret = "synthetic-unset-argv-secret";
        const rawInitialArgs = ["--token", rawUnsetSecret, "--verbose"];
        const rawEnvName = rawSpaceSafe
          ? "SAFE_LABEL"
          : `API_KEY${rawKind?.startsWith("space-") ? " " : "\t"}${rawSpaceSecret}`;
        const rawEnv = { [rawEnvName]: "visible-label" };
        const rawSafeServer = { enabled: false, command: "/usr/bin/true", args: ["--verbose"] };
        const rawChange = rawCase
          ? {
              path: rawJson
                ? rawBase
                : rawSpace
                  ? `${rawBase}${rawDirect ? `.env[${JSON.stringify(rawEnvName)}]` : rawSpaceSafe || rawKind?.endsWith("map") ? ".env" : ""}`
                  : `${rawBase}${rawKind === "unrelated" ? ".env.SAFE_LABEL" : rawIndexedUnset ? ".args[0]" : ".args"}`,
              value: rawJson
                ? rawSafeServer
                : rawSpace
                  ? rawDirect
                    ? "visible-label"
                    : rawSpaceSafe || rawKind?.endsWith("map")
                      ? rawEnv
                      : { enabled: false, command: "/usr/bin/true", env: rawEnv }
                  : ["--verbose"],
            }
          : undefined;
        const rawJsonText =
          rawKind === "comments"
            ? '{/* ordinary JSON5 */ enabled:false, command:"/usr/bin/true", args:["--verbose"],}'
            : `{enabled:false, command:"/usr/bin/true", args:["--token",${JSON.stringify(rawJsonSecret)}], args:["--verbose"]}`;
        const colonEnv = scenario.startsWith("colon-env ");
        const colonDenied = scenario.endsWith(" denied");
        const colonSafe = scenario.endsWith(" safe-colon");
        const colonSecret = "synthetic-colon-env-secret";
        const colonName = colonSafe ? "TRACE:LABEL" : `API_KEY: ${colonSecret}`;
        const colonRoot = scenario.startsWith("colon-env node") ? "nodeHost.mcp" : "mcp";
        const colonMap = { [colonName]: "visible-label" };
        const colonChange = colonEnv
          ? {
              path: `${colonRoot}.servers.docs${scenario.endsWith(" direct") || colonSafe ? `.env[${JSON.stringify(colonName)}]` : scenario.endsWith(" map") ? ".env" : ""}`,
              value:
                scenario.endsWith(" direct") || colonSafe
                  ? "visible-label"
                  : scenario.endsWith(" map")
                    ? colonMap
                    : { enabled: false, command: "/usr/bin/true", env: colonMap },
            }
          : undefined;
        if (colonEnv) {
          const mcp = {
            servers: {
              docs: { enabled: false, command: "/usr/bin/true", env: { ORIGINAL: "unchanged" } },
            },
          };
          if (colonRoot === "nodeHost.mcp") {
            config.nodeHost = { mcp };
          } else {
            config.mcp = mcp;
          }
        }
        const typedEnv = scenario.startsWith("typed-env ");
        const envDenied = scenario === "typed-env denied";
        const envSafe = scenario === "typed-env safe";
        const envSecret = "synthetic-inline-env-credential";
        const envValues = { API_KEY: envSecret, SAFE_LABEL: "visible-label" };
        const envChange = typedEnv
          ? {
              path:
                scenario === "typed-env direct"
                  ? "skills.entries.weather.env.API_KEY"
                  : envSafe
                    ? "skills.entries.weather.env.SAFE_LABEL"
                    : scenario === "typed-env map"
                      ? "skills.entries.weather.env"
                      : "skills.entries.weather",
              value:
                scenario === "typed-env direct"
                  ? envSecret
                  : envSafe
                    ? "visible-label"
                    : scenario === "typed-env map"
                      ? envValues
                      : { enabled: false, env: envValues },
            }
          : undefined;
        if (typedEnv) {
          config.skills = {
            entries: {
              weather: {
                enabled: false,
                env: { API_KEY: "synthetic-original-env", SAFE_LABEL: "original-label" },
              },
            },
          };
        }
        const richPath = scenario.startsWith("rich-path ");
        const declaredField = scenario.startsWith("declared-field ");
        const richKey = "syntheticopaquecredential";
        const richValue = { [richKey]: "visible-value" };
        const modelValue = {
          id: "synthetic-model",
          name: "Synthetic model",
          reasoning: false,
          input: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          maxTokens: 1234,
        };
        const providerValue = {
          baseUrl: "https://example.invalid/v1",
          api: "openai-completions" as const,
          maxTokens: 4321,
          models: [modelValue],
        };
        const urlShape = scenario.startsWith("url-shape ");
        const [, urlOwner, urlKind] = urlShape ? scenario.split(" ") : [];
        const urlMalformed = urlKind === "array" || urlKind === "object";
        const urlDenied = urlKind === "denied";
        const urlSecret = "synthetic-url-value-secret";
        const urlCredential = `https://user:${urlSecret}@example.test/v1`;
        const urlSafe = "https://example.test/visible-route";
        const urlOriginal = "https://example.test/original";
        const urlChange = urlShape
          ? {
              path:
                urlOwner === "provider"
                  ? "models.providers.synthetic.baseUrl"
                  : `${urlOwner === "node" ? "nodeHost.mcp" : "mcp"}.servers.docs.url`,
              value:
                urlKind === "array"
                  ? [urlCredential]
                  : urlKind === "object"
                    ? { endpoint: urlCredential }
                    : urlKind === "safe"
                      ? urlSafe
                      : urlCredential,
            }
          : undefined;
        if (urlShape) {
          if (urlOwner === "provider") {
            config.models = {
              providers: { synthetic: { ...providerValue, baseUrl: urlOriginal } },
            };
          } else {
            const mcp = { servers: { docs: { enabled: false, url: urlOriginal } } };
            if (urlOwner === "node") {
              config.nodeHost = { mcp };
            } else {
              config.mcp = mcp;
            }
          }
        }
        const richChange = richPath
          ? {
              path:
                scenario === "rich-path direct"
                  ? `gateway.auth.token[${JSON.stringify(richKey)}]`
                  : scenario === "rich-path auth"
                    ? "gateway.auth"
                    : "gateway",
              value:
                scenario === "rich-path direct"
                  ? "visible-value"
                  : scenario === "rich-path auth"
                    ? { token: richValue }
                    : { auth: { token: richValue } },
            }
          : declaredField
            ? {
                path:
                  scenario === "declared-field model"
                    ? "models.providers.synthetic.models[0]"
                    : scenario === "declared-field model-scalar"
                      ? "models.providers.synthetic.models[0].maxTokens"
                      : scenario === "declared-field provider-scalar"
                        ? "models.providers.synthetic.maxTokens"
                        : "models.providers.synthetic",
                value:
                  scenario === "declared-field model"
                    ? modelValue
                    : scenario === "declared-field model-scalar"
                      ? 1234
                      : scenario === "declared-field provider-scalar"
                        ? 4321
                        : providerValue,
              }
            : undefined;
        if (richPath) {
          config.gateway = { auth: { mode: "none" } };
        }
        if (declaredField) {
          config.models = {
            providers: {
              synthetic: {
                ...providerValue,
                maxTokens: 1000,
                models: [{ ...modelValue, maxTokens: 1000 }],
              },
            },
          };
        }
        const pathEmbedding = scenario.startsWith("path-embedding ");
        const pathDirect = scenario === "path-embedding direct";
        const pathOuter = scenario === "path-embedding gateway";
        const embeddedPathKey = "token=synthetic-path-credential";
        const embeddedPath = pathDirect
          ? `gateway.auth[${JSON.stringify(embeddedPathKey)}]`
          : pathOuter
            ? "gateway"
            : "gateway.auth";
        const embeddedValue = pathDirect
          ? "visible-value"
          : pathOuter
            ? { auth: { [embeddedPathKey]: "visible-value" } }
            : { [embeddedPathKey]: "visible-value" };
        if (pathEmbedding) {
          config.gateway = { auth: { mode: "none" } };
        }
        const wholeArgv = scenario.startsWith("whole-argv ");
        const [, wholeRoot, wholeKind] = wholeArgv ? scenario.split(" ") : [];
        const wholeNested = wholeKind === "nested-env";
        const wholeRef = {
          source: wholeKind === "store" ? "store" : "env",
          provider: "default",
          id: "OCF_663_SYNTHETIC_ARGV_REF",
        };
        const wholeRootPath =
          wholeRoot === "policy"
            ? "security.installPolicy.exec"
            : `${wholeRoot === "node" ? "nodeHost.mcp" : "mcp"}.servers.docs`;
        const wholePath = wholeRootPath + (wholeNested ? "" : ".args");
        const scalarArgv = scenario.endsWith("malformed scalar argv");
        const policyScenario = scenario.startsWith("install-policy ") || wholeRoot === "policy";
        const policyCommand = `${fixture.workspaceDir}/synthetic-disabled-install-policy.sh`;
        const policyMarker = `${policyCommand}.invoked`;
        const policyArgs = ["--token", "synthetic-policy-secret", "COMPLETE_POLICY_END"];
        const policyExec = {
          source: "exec" as const,
          command: policyCommand,
          args: policyArgs,
          env: { TOKEN: "synthetic-hidden-value" },
        };
        const wholeValue = wholeNested
          ? {
              ...(wholeRoot === "policy"
                ? policyExec
                : { enabled: false, command: "/usr/bin/true" }),
              args: wholeRef,
            }
          : wholeKind === "template"
            ? "${OCF_663_SYNTHETIC_ARGV_REF}"
            : wholeRef;
        const policyInvalid = scenario === "install-policy invalid argv";
        const policyScalar = scenario === "install-policy scalar argv";
        const policyNested = scenario === "install-policy nested exec";
        const policyChange = policyScenario
          ? {
              path: `security.installPolicy.exec${policyNested ? "" : policyScalar ? ".args[1]" : ".args"}`,
              value: scalarArgv
                ? "--token=synthetic-scalar-secret"
                : policyNested
                  ? policyExec
                  : policyScalar
                    ? "synthetic-policy-secret"
                    : policyInvalid
                      ? ["--token", "synthetic-policy-secret", null]
                      : policyArgs,
              unavailable: scalarArgv || policyInvalid || policyScalar,
              denied: scenario === "install-policy denied argv",
            }
          : undefined;
        if (policyChange) {
          await fs.writeFile(policyCommand, '#!/bin/sh\n: > "$0.invoked"\nexit 0\n', {
            mode: 0o700,
          });
          config.security = {
            installPolicy: {
              enabled: false,
              exec: { ...policyExec, args: ["--token", "synthetic-policy-original"] },
            },
          };
        }
        if (rawCase) {
          const initial = {
            enabled: false,
            command: "/usr/bin/true",
            args: rawInitialArgs,
            env: { SAFE_LABEL: "present" },
          };
          if (rawRoot === "policy") {
            await fs.writeFile(policyCommand, '#!/bin/sh\n: > "$0.invoked"\nexit 0\n', {
              mode: 0o700,
            });
            config.security = {
              installPolicy: {
                enabled: false,
                exec: {
                  source: "exec",
                  command: policyCommand,
                  args: rawInitialArgs,
                  env: { SAFE_LABEL: "present" },
                },
              },
            };
          } else if (rawRoot === "node") {
            config.nodeHost = { mcp: { servers: { docs: initial } } };
          } else {
            config.mcp = { servers: { docs: initial } };
          }
        }
        const structuredValue = structuredString
          ? "{ordinary plain string"
          : {
              ...(structuredRoot === "policy" ? { source: "exec" as const } : { enabled: false }),
              command: structuredRoot === "policy" ? policyCommand : "/usr/bin/true",
              args: ["--verbose"],
            };
        const shapeServer = {
          ...(structuredRoot === "policy" ? { source: "exec" as const } : { enabled: false }),
          command: structuredRoot === "policy" ? policyCommand : "/usr/bin/true",
          args: ["--token", structuredSecret],
        };
        const shapeValue =
          structuredKind === "nested"
            ? structuredRoot === "policy"
              ? { enabled: false, exec: [shapeServer] }
              : { docs: [shapeServer] }
            : [shapeServer];
        const structuredRaw =
          shapeCase && structuredInvalid
            ? JSON.stringify(shapeValue)
            : structuredInvalid
              ? structuredKind === "bracket"
                ? `[{env:{API_KEY:${JSON.stringify(structuredSecret)}}}`
                : `{enabled:false,args:["--token",${JSON.stringify(structuredSecret)}]`
              : structuredString
                ? "{ordinary plain string"
                : structuredKind === "comments"
                  ? `/* ordinary JSON5 */ ${JSON.stringify(structuredValue)}`
                  : JSON.stringify(structuredValue);
        if (structuredCase && !structuredString) {
          const initial = { enabled: false, command: "/usr/bin/true", args: ["--original"] };
          if (structuredRoot === "policy") {
            await fs.writeFile(policyCommand, '#!/bin/sh\n: > "$0.invoked"\nexit 0\n', {
              mode: 0o700,
            });
            config.security = {
              installPolicy: {
                enabled: false,
                exec: { source: "exec", command: policyCommand, args: ["--original"] },
              },
            };
          } else if (structuredRoot === "node") {
            config.nodeHost = { mcp: { servers: { docs: initial } } };
          } else {
            config.mcp = { servers: { docs: initial } };
          }
        }
        if (pathIdentity) {
          config.gateway = { port: 18789, auth: { mode: "none", token: "synthetic-host-token" } };
          config.secrets = {
            providers: {
              vault: { source: "env", allowlist: [] },
              [pathSecret]: { source: "env", allowlist: [] },
            },
          };
          config.mcp = {
            servers: {
              docs: { enabled: false, command: "/usr/bin/true", env: { SAFE_LABEL: "present" } },
              ...(pathControlUnset
                ? { "docs\u202Ecopy": { enabled: false, command: "/usr/bin/true" } }
                : {}),
            },
          };
        }
        const longText = scenario.endsWith("long text");
        const mixedTemplate = scenario.endsWith("mixed template config");
        const templateFlag = scenario.endsWith("template flag config");
        const denied = scenario === "denied long text";
        if (reference) {
          const command = `${fixture.workspaceDir}/synthetic-secret-provider.sh`;
          await fs.writeFile(command, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
          config.gateway =
            reference.root === "gateway.auth.token"
              ? { auth: { token: reference.initial } }
              : { remote: { token: reference.initial } };
          config.secrets = {
            providers: {
              mounted: { source: "file", path: "/synthetic/never-read.json" },
              "mounted-other": { source: "file", path: "/synthetic/other-never-read.json" },
              single: { source: "file", path: "/synthetic/single-never-read", mode: "singleValue" },
              vault: { source: "exec", command },
              default: { source: "exec", command },
            },
          };
        }
        const indexed = scenario.endsWith("indexed args");
        const malformed = scenario.includes("malformed");
        const directArgs = scenario.endsWith("malformed args") || scalarArgv;
        const embeddedKey = scenario.includes("embedded");
        const keyContainer = scenario.includes("header") ? "headers" : "env";
        const directContainer = embeddedKey && scenario.endsWith("container");
        const colonKey = scenario.includes("colon");
        const keyName = colonKey
          ? "Authorization: Bearer synthetic-key-secret"
          : "Authorization=synthetic-key-secret";
        const keyValue = { [keyName]: "synthetic-key-value" };
        const nodeHost = scenario.startsWith("node-host") || wholeRoot === "node";
        const originalArgument = "synthetic-original-credential";
        if (indexed || malformed || embeddedKey || (wholeArgv && wholeRoot !== "policy")) {
          const mcp = {
            servers: {
              [scalarArgv || wholeArgv ? "docs" : "secrets-docs"]: {
                enabled: false,
                command: "/usr/bin/true",
                args: ["--token", originalArgument],
              },
            },
          };
          if (nodeHost) {
            config.nodeHost = { mcp };
          } else {
            config.mcp = mcp;
          }
        }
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
        await metadata.run(async () => {
          const snapshot = await readConfigFileSnapshot();
          const inference = await createSystemAgentVerifiedInferenceTestFixture(config, snapshot);
          const engine = new SystemAgentChatEngine({
            surface: "gateway",
            operatorApprovalOnly: true,
            verifiedInference: inference.binding,
          });
          const context = createContext(
            [
              [
                "openclaw.chat",
                "operator.admin",
                "system-agent",
                systemAgentHandlers["openclaw.chat"]!,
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
          let applied = false;
          context.broadcast = (event, payload) => {
            if (event === "openclaw.approval.requested") {
              requested.resolve();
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
                    toolConstructionPlan: {
                      includeBaseCodingTools: false,
                      includeShellTools: false,
                      includeChannelTools: false,
                      includeOpenClawTools: true,
                      includePluginTools: false,
                    },
                  });
                  const tool = tools.find((entry) => entry.name === "openclaw");
                  assert(tool);
                  const configPath = pathIdentity
                    ? pathTarget
                    : structuredCase
                      ? structuredPath
                      : rawChange
                        ? rawChange.path
                        : urlChange
                          ? urlChange.path
                          : colonChange
                            ? colonChange.path
                            : envChange
                              ? envChange.path
                              : richChange
                                ? richChange.path
                                : pathEmbedding
                                  ? embeddedPath
                                  : wholeArgv
                                    ? wholePath
                                    : policyChange
                                      ? policyChange.path
                                      : edgeAuth
                                        ? edgeAuth.path
                                        : reference
                                          ? `${reference.root}${reference.field ? `.${reference.field}` : ""}`
                                          : longText
                                            ? "messages.responsePrefix"
                                            : `${nodeHost ? "nodeHost.mcp" : "mcp"}.servers.${scalarArgv ? "docs" : "secrets-docs"}${indexed ? ".args[1]" : directArgs ? ".args" : directContainer ? `.${keyContainer}` : ""}`;
                  const value = structuredCase
                    ? structuredValue
                    : rawChange
                      ? rawChange.value
                      : urlChange
                        ? urlChange.value
                        : colonChange
                          ? colonChange.value
                          : envChange
                            ? envChange.value
                            : richChange
                              ? richChange.value
                              : pathEmbedding
                                ? embeddedValue
                                : wholeArgv
                                  ? wholeValue
                                  : policyChange
                                    ? policyChange.value
                                    : scalarArgv
                                      ? "--token=synthetic-scalar-secret"
                                      : edgeAuth
                                        ? edgeAuth.value
                                        : embeddedKey
                                          ? directContainer
                                            ? keyValue
                                            : {
                                                enabled: false,
                                                command: "/usr/bin/true",
                                                [keyContainer]: keyValue,
                                              }
                                          : reference
                                            ? reference.value
                                            : longText
                                              ? "x".repeat(650) + "\u202E_COMPLETE_PROPOSAL_END"
                                              : directArgs
                                                ? ["--token", "synthetic-argv-secret", null]
                                                : indexed
                                                  ? "synthetic-argv-secret"
                                                  : {
                                                      enabled: false,
                                                      command: "/usr/bin/true",
                                                      args: malformed
                                                        ? ["--token", "synthetic-argv-secret", null]
                                                        : [
                                                            templateFlag
                                                              ? "${OCF_SYNTHETIC_FLAG:---token}"
                                                              : "--token",
                                                            mixedTemplate
                                                              ? "${OCF_SYNTHETIC_REVIEW_A:-synthetic-fallback}"
                                                              : "synthetic-argv-secret",
                                                            "COMPLETE_COMMAND_END",
                                                          ],
                                                      env: {
                                                        TOKEN: mixedTemplate
                                                          ? "prefix-${OCF_SYNTHETIC_REVIEW_B}"
                                                          : "synthetic-hidden-value",
                                                      },
                                                    };
                  const readValue = async () =>
                    getAtPath(
                      JSON.parse(await fs.readFile(fixture.configPath, "utf8")),
                      parseConfigSetPath(configPath),
                    ).value;
                  const originalValue = getAtPath(config, parseConfigSetPath(configPath)).value;
                  const rawReadArgs = async () =>
                    getAtPath(
                      JSON.parse(await fs.readFile(fixture.configPath, "utf8")),
                      parseConfigSetPath(`${rawBase}.args`),
                    ).value;
                  const command = pathIdentity
                    ? pathCommand
                    : reference?.unset
                      ? `config unset ${configPath}`
                      : structuredCase
                        ? `config set ${configPath} ${structuredRaw}`
                        : rawJson
                          ? `config set ${configPath} ${rawJsonText}`
                          : rawUnset && rawKind !== "replacement"
                            ? `config unset ${configPath}`
                            : wholeArgv && (wholeKind === "env" || wholeKind === "store")
                              ? `config set-ref ${configPath} ${wholeKind} OCF_663_SYNTHETIC_ARGV_REF`
                              : `config set ${configPath} ${JSON.stringify(value)}`;
                  const proposalHash = hashSystemAgentOperation(parseSystemAgentOperation(command));
                  const pending = tool.execute("approve-config-change", {
                    message: command,
                    sessionId: "approved-result",
                  });
                  try {
                    if (pathIdentity && !pathUnset) {
                      const result = await withinTest(pending, test.signal);
                      expect(await manager.listPendingRecords()).toEqual([]);
                      expect(applied).toBe(false);
                      expect(await readValue()).toEqual(originalValue);
                      if (pathProtectedRead) {
                        expect(JSON.stringify(result)).not.toContain(pathSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(pathSecret);
                        expect(JSON.stringify(result)).toContain("<redacted path>");
                      } else {
                        expect(JSON.stringify(result)).toContain(
                          pathKind === "schema-root" ? "Schema for ." : pathTarget,
                        );
                      }
                      return;
                    }
                    if (
                      pathHiddenUnset ||
                      (rawSpace && !rawSpaceSafe) ||
                      rawIndexedUnset ||
                      (colonEnv && !colonSafe) ||
                      richPath ||
                      pathEmbedding ||
                      indexed ||
                      embeddedKey ||
                      edgeAuth?.unavailable ||
                      policyScalar ||
                      reference?.unavailable
                    ) {
                      const result = await withinTest(
                        awaitGateBeforeSettlement(
                          pending,
                          requested.promise,
                          "incomplete sensitive identity must be declined before an approval is published",
                        ),
                        test.signal,
                      );
                      expect(result.details).toMatchObject({
                        reply: expect.stringContaining(
                          rawDirect ||
                            pathDirect ||
                            scenario === "edge-auth pasted bracket" ||
                            (colonEnv && (scenario.endsWith(" direct") || colonSafe))
                            ? "Invalid config path. Check its quoting or escaping"
                            : rawIndexedUnset || indexed || policyScalar
                              ? "complete updated args list"
                              : reference?.field
                                ? "complete SecretRef"
                                : pathHiddenUnset
                                  ? "openclaw config unset locally"
                                  : "openclaw config set locally",
                        ),
                      });
                      expect(JSON.stringify(result)).not.toContain("synthetic-argv-secret");
                      expect(JSON.stringify(result)).not.toContain("synthetic-key-secret");
                      expect(JSON.stringify(result)).not.toContain("synthetic-edge-secret");
                      expect(JSON.stringify(result)).not.toContain("synthetic-space-secret");
                      expect(JSON.stringify(result)).not.toContain("synthetic-policy-secret");
                      if (richPath) {
                        expect(JSON.stringify(result)).not.toContain(richKey);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(richKey);
                      }
                      if (pathEmbedding) {
                        expect(JSON.stringify(result)).not.toContain("synthetic-path-credential");
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(
                          "synthetic-path-credential",
                        );
                      }
                      if (scalarArgv) {
                        expect(JSON.stringify(result)).not.toContain("synthetic-scalar-secret");
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(
                          "synthetic-scalar-secret",
                        );
                      }
                      if (reference) {
                        expect(JSON.stringify(result)).not.toContain(reference.initial.id);
                        if (reference.field === "id" || typeof reference.value === "object") {
                          expect(JSON.stringify(result)).not.toContain(
                            typeof reference.value === "object"
                              ? reference.value.id
                              : reference.value,
                          );
                        }
                      }
                      if (pathHiddenUnset) {
                        expect(JSON.stringify(result)).not.toContain(pathTarget);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(pathTarget);
                      }
                      if (structuredInvalid) {
                        expect(JSON.stringify(result)).not.toContain(structuredSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(
                          structuredSecret,
                        );
                      }
                      if (rawSpace || rawIndexedUnset) {
                        expect(JSON.stringify(result)).not.toContain(rawSpaceSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(
                          rawSpaceSecret,
                        );
                        if (rawIndexedUnset) {
                          expect(await rawReadArgs()).toEqual(rawInitialArgs);
                        }
                      }
                      if (urlMalformed) {
                        expect(JSON.stringify(result)).not.toContain(urlSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(urlSecret);
                      }
                      if (colonEnv) {
                        expect(JSON.stringify(result)).not.toContain(colonSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(colonSecret);
                      }
                      expect(await manager.listPendingRecords()).toEqual([]);
                      expect(applied).toBe(false);
                      expect(await readValue()).toEqual(originalValue);
                      if (pathHiddenUnset && !pathDenied) {
                        await runConfigUnset({ path: configPath });
                        expect(await readValue()).toBeUndefined();
                      }
                      if (structuredInvalid) {
                        let writerError: string | undefined;
                        try {
                          await runConfigSet({
                            path: configPath,
                            value: structuredRaw,
                            cliOptions: {},
                            throwOnError: true,
                          });
                        } catch (error) {
                          writerError = String(error);
                        }
                        expect(writerError).toBeDefined();
                        expect(await readValue()).toEqual(originalValue);
                      }
                      if (urlMalformed) {
                        let writerError: string | undefined;
                        try {
                          await runConfigSet({
                            path: configPath,
                            value: JSON.stringify(value),
                            cliOptions: {},
                            throwOnError: true,
                          });
                        } catch (error) {
                          writerError = String(error);
                        }
                        expect(writerError).toBeDefined();
                        expect(await readValue()).toEqual(originalValue);
                      }
                      if (rawSpace) {
                        await runConfigSet({
                          path: configPath,
                          value: JSON.stringify(value),
                          cliOptions: {},
                          throwOnError: true,
                        });
                        expect(await readValue()).toEqual(value);
                      }
                      if (colonEnv) {
                        await runConfigSet({
                          path: configPath,
                          value: JSON.stringify(value),
                          cliOptions: {},
                          throwOnError: true,
                        });
                        expect(await readValue()).toEqual(value);
                      }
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
                    if (longText) {
                      expect(record.request.description).toContain(
                        escapeApprovalReviewJson(JSON.stringify(value)),
                      );
                      expect(record.request.description).not.toContain("\u202E");
                      expect(record.request.description).toContain("\\u202e");
                    }
                    expect(record.request.description).not.toContain("synthetic-argv-secret");
                    expect(record.request.proposalHash).toBe(proposalHash);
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
                    const evidence = respond.mock.calls[0]?.[1] as Array<{
                      id: string;
                      request: SystemAgentApprovalRequestPayload;
                    }>;
                    expect(evidence[0]?.id).toBe(record.id);
                    expect(evidence[0]?.request.proposalHash).toBe(proposalHash);
                    expect(evidence[0]?.request.description).toBe(record.request.description);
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
                    if (mixedTemplate) {
                      expect(record.request.description).toContain(
                        "${OCF_SYNTHETIC_REVIEW_A:-<redacted>}",
                      );
                      expect(record.request.description).toContain("${OCF_SYNTHETIC_REVIEW_B}");
                      expect(record.request.description).not.toContain("synthetic-fallback");
                      expect(record.request.description).not.toContain("synthetic-env-value");
                      expect(record.request.description).not.toContain("COMPLETE_COMMAND_END");
                      expect(JSON.stringify(engine.historySince(0))).not.toContain(
                        "OCF_SYNTHETIC_REVIEW",
                      );
                    }
                    if (templateFlag) {
                      expect(record.request.description).toContain(
                        "${OCF_SYNTHETIC_FLAG:-<redacted>}",
                      );
                      expect(JSON.stringify(engine.historySince(0))).not.toContain(
                        "synthetic-argv-secret",
                      );
                    }
                    if (
                      structuredInvalid ||
                      urlMalformed ||
                      wholeArgv ||
                      malformed ||
                      policyInvalid ||
                      reference?.invalid
                    ) {
                      expect(record.request.description).toContain("<redacted>");
                      for (const secret of [
                        structuredSecret,
                        urlSecret,
                        "synthetic-argv-secret",
                        "synthetic-policy-secret",
                        "synthetic-scalar-secret",
                        "synthetic-reference-secret",
                      ]) {
                        expect(record.request.description).not.toContain(secret);
                      }
                      await manager.resolve(record.id, "allow-once", "human-operator");
                      await withinTest(pending, test.signal);
                      expect(applied).toBe(false);
                      expect(await readValue()).toEqual(originalValue);
                      return;
                    }
                    if (pathIdentity) {
                      if (pathHiddenUnset) {
                        expect(record.request.description).toContain(
                          "remove config <redacted path>",
                        );
                        expect(evidence[0]?.request.description).not.toContain(pathTarget);
                      } else {
                        expect(evidence[0]?.request.description).toContain(
                          pathControlUnset
                            ? escapeApprovalReviewJson(JSON.stringify(pathTarget))
                            : pathTarget,
                        );
                        expect(evidence[0]?.request.description).not.toContain("\u202E");
                      }
                      await manager.resolve(
                        record.id,
                        pathDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!pathDenied);
                      expect(await readValue()).toEqual(pathDenied ? originalValue : undefined);
                      return;
                    }
                    if (structuredCase) {
                      if (structuredInvalid) {
                        expect(record.request.description).toContain(structuredSecret);
                        expect(JSON.stringify(engine.historySince(0))).toContain(structuredSecret);
                        expect(evidence[0]?.request.description).toContain(structuredSecret);
                      }
                      await manager.resolve(
                        record.id,
                        structuredDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(
                        !structuredDenied && !structuredInvalid,
                      );
                      expect(await readValue()).toEqual(
                        structuredDenied || structuredInvalid ? originalValue : value,
                      );
                      return;
                    }
                    if (rawCase) {
                      if (rawJson && rawKind !== "comments") {
                        expect(record.request.description).not.toContain(rawJsonSecret);
                        expect(JSON.stringify(engine.historySince(0))).not.toContain(rawJsonSecret);
                        expect(evidence[0]?.request.description).not.toContain(rawJsonSecret);
                      }
                      if (rawSpace && !rawSpaceSafe) {
                        expect(record.request.description.includes(rawSpaceSecret)).toBe(rawDirect);
                        expect(
                          JSON.stringify(engine.historySince(0)).includes(rawSpaceSecret),
                        ).toBe(rawDirect);
                        expect(evidence[0]?.request.description).toContain(rawSpaceSecret);
                      }
                      await manager.resolve(
                        record.id,
                        rawDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!rawDenied);
                      if (rawUnset) {
                        if (rawIndexedUnset) {
                          expect(await rawReadArgs()).toEqual(
                            rawDenied ? rawInitialArgs : [rawUnsetSecret, "--verbose"],
                          );
                        } else {
                          expect(await readValue()).toEqual(
                            rawKind === "replacement" ? value : undefined,
                          );
                        }
                      } else {
                        expect(await readValue()).toEqual(rawDenied ? originalValue : value);
                      }
                      return;
                    }
                    if (urlShape) {
                      expect(record.request.description).not.toContain(urlSecret);
                      expect(JSON.stringify(engine.historySince(0))).not.toContain(urlSecret);
                      expect(evidence[0]?.request.description).not.toContain(urlSecret);
                      expect(evidence[0]?.request.description).toContain("example.test");
                      await manager.resolve(
                        record.id,
                        urlDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!urlDenied);
                      expect(await readValue()).toEqual(urlDenied ? originalValue : value);
                      return;
                    }
                    if (colonEnv) {
                      if (!colonSafe) {
                        if (scenario.endsWith(" direct")) {
                          expect(record.request.description).toContain(colonSecret);
                          expect(JSON.stringify(engine.historySince(0))).toContain(colonSecret);
                        } else {
                          expect(record.request.description).not.toContain(colonSecret);
                          expect(JSON.stringify(engine.historySince(0))).not.toContain(colonSecret);
                        }
                        expect(evidence[0]?.request.description).toContain(colonSecret);
                      }
                      await manager.resolve(
                        record.id,
                        colonDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!colonDenied);
                      expect(await readValue()).toEqual(colonDenied ? originalValue : value);
                      return;
                    }
                    if (typedEnv) {
                      expect(record.request.description).not.toContain(envSecret);
                      expect(JSON.stringify(engine.historySince(0))).not.toContain(envSecret);
                      expect(evidence[0]?.request.description).not.toContain(envSecret);
                      expect(evidence[0]?.request.description).toContain(
                        envSafe ? "visible-label" : "API_KEY",
                      );
                      await manager.resolve(
                        record.id,
                        envDenied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!envDenied);
                      expect(await readValue()).toEqual(envDenied ? originalValue : value);
                      return;
                    }
                    if (declaredField) {
                      expect(evidence[0]?.request.description).toContain(
                        String(
                          scenario.endsWith("model-scalar")
                            ? 1234
                            : scenario.endsWith("provider-scalar")
                              ? 4321
                              : "maxTokens",
                        ),
                      );
                      const deny = scenario === "declared-field denied";
                      await manager.resolve(
                        record.id,
                        deny ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!deny);
                      expect(await readValue()).toEqual(deny ? originalValue : value);
                      return;
                    }
                    if (policyChange) {
                      expect(record.request.description).not.toContain("synthetic-policy-secret");
                      expect(evidence[0]?.request.description).not.toContain(
                        "synthetic-policy-secret",
                      );
                      expect(evidence[0]?.request.description).not.toContain(
                        "synthetic-hidden-value",
                      );
                      expect(evidence[0]?.request.description).toContain("COMPLETE_POLICY_END");
                      await manager.resolve(
                        record.id,
                        policyChange.denied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!policyChange.denied);
                      expect(await readValue()).toEqual(
                        policyChange.denied ? originalValue : value,
                      );
                      return;
                    }
                    if (edgeAuth) {
                      expect(evidence[0]?.request.description).not.toContain(
                        "synthetic-edge-value",
                      );
                      expect(evidence[0]?.request.description).toContain("X-Trace-Id");
                      await manager.resolve(
                        record.id,
                        edgeAuth.denied ? "deny" : "allow-once",
                        "human-operator",
                      );
                      const result = await pending;
                      expect(applied, JSON.stringify(result)).toBe(!edgeAuth.denied);
                      expect(await readValue()).toEqual(edgeAuth.denied ? originalValue : value);
                      return;
                    }
                    expect(evidence[0]?.request.description).toContain(
                      reference
                        ? JSON.stringify(value)
                        : mixedTemplate
                          ? "${OCF_SYNTHETIC_REVIEW_A:-<redacted>}"
                          : longText
                            ? "COMPLETE_PROPOSAL_END"
                            : "COMPLETE_COMMAND_END",
                    );
                    expect(evidence[0]?.request.description).not.toContain(
                      "synthetic-hidden-value",
                    );
                    expect(evidence[0]?.request.description).not.toContain("synthetic-argv-secret");
                    const presentation = prepareExecApprovalPresentation(
                      "system-agent",
                      record.request,
                      record.request.allowedDecisions,
                    );
                    if (longText) {
                      expect(presentation).toMatchObject({
                        kind: "system-agent",
                        proposalHash,
                        description: expect.stringMatching(
                          /… \[truncated; review full request\]$/u,
                        ),
                      });
                    }
                    if (reference) {
                      expect(await readValue()).toEqual(reference.initial);
                    } else {
                      expect(await readValue()).toBeUndefined();
                    }
                    await manager.resolve(
                      record.id,
                      denied ? "deny" : "allow-once",
                      "human-operator",
                    );
                    const result = await pending;
                    if (denied) {
                      expect(applied).toBe(false);
                      expect(await readValue()).toBeUndefined();
                      return;
                    }
                    expect(applied, JSON.stringify(result)).toBe(true);
                    expect(await readValue()).toEqual(value);
                    expect(result.details).toMatchObject({
                      reply: expect.stringContaining("done: config.set"),
                    });
                  } finally {
                    for (const record of await manager.listPendingRecords()) {
                      await manager.resolve(record.id, "deny", "test-cleanup");
                    }
                    await manager.drain();
                    await Promise.allSettled([pending]);
                    if (
                      policyChange ||
                      (rawUnset && rawRoot === "policy") ||
                      (structuredCase && structuredRoot === "policy")
                    ) {
                      await expect(fs.stat(policyMarker)).rejects.toMatchObject({ code: "ENOENT" });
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
