import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import { productModelConfig, productProvider } from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

type CronRunsResponse = {
  entries?: Array<{
    jobId?: string;
    status?: string;
    summary?: string;
    error?: string;
  }>;
};

it.each([
  {
    name: "keeps refused subagents cancellation pending across failed dispatched skills_read and write",
    toolSearch: true,
    pluginMode: "none" as const,
    steps: [
      {
        name: "dispatch_action",
        args: { id: "subagents", args: { action: "cancel", runId: "outside-tree" } },
      },
      {
        name: "dispatch_action",
        args: { id: "skills_read", args: { name: "missing-skill" } },
      },
      {
        name: "write",
        args: { path: "DECISIONS.md", content: "updated\n" },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Subagents failed/i,
    expectedWrittenContent: "updated\n",
  },
  {
    name: "preserves ok outcome when direct read failure follows direct subagents failure before write",
    toolSearch: false,
    pluginMode: "none" as const,
    steps: [
      {
        name: "subagents",
        args: { action: "cancel", runId: "outside-tree" },
      },
      {
        name: "read",
        args: { path: "missing-file.md" },
      },
      {
        name: "write",
        args: { path: "DECISIONS.md", content: "updated\n" },
      },
    ],
    expectedStatus: "ok" as const,
    expectedErrorPattern: undefined,
    expectedWrittenContent: "updated\n",
  },
  {
    name: "keeps before_tool_call-vetoed dispatched skills_read pending across real write and NO_REPLY",
    toolSearch: true,
    pluginMode: "veto-skills-read" as const,
    steps: [
      {
        name: "dispatch_action",
        args: { id: "skills_read", args: { name: "demo" } },
      },
      {
        name: "write",
        args: { path: "DECISIONS.md", content: "updated after veto\n" },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Skill Read blocked/i,
    expectedWrittenContent: "updated after veto\n",
  },
  {
    name: "keeps failed skills_read pending when followed only by an intentionally suppressed dispatched message send",
    toolSearch: true,
    pluginMode: "suppress-message" as const,
    steps: [
      {
        name: "dispatch_action",
        args: { id: "skills_read", args: { name: "missing-skill" } },
      },
      {
        name: "dispatch_action",
        args: {
          id: "message",
          args: {
            action: "send",
            channel: "slack",
            target: "U12345",
            message: "cron status update",
          },
        },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Skill Read failed/i,
    expectedWrittenContent: undefined,
  },
  {
    name: "keeps failed skills_read pending when followed only by a dispatched gated catalog tool",
    toolSearch: true,
    pluginMode: "none" as const,
    steps: [
      {
        name: "dispatch_action",
        args: { id: "skills_read", args: { name: "missing-skill" } },
      },
      {
        name: "dispatch_action",
        args: { id: "nodes", args: { action: "status" } },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Skill Read failed/i,
    expectedWrittenContent: undefined,
  },
  {
    name: "keeps a plugin-registered direct skills_read failure pending after write when no installed skills exist",
    toolSearch: false,
    pluginMode: "plugin-skills-read" as const,
    steps: [
      {
        name: "skills_read",
        args: { name: "missing-skill" },
      },
      {
        name: "write",
        args: { path: "DECISIONS.md", content: "updated after plugin failure\n" },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Skill Read failed/i,
    expectedWrittenContent: "updated after plugin failure\n",
  },
  {
    name: "keeps a core-id plugin dispatched skills_read failure pending after write when no installed skills exist",
    toolSearch: true,
    pluginMode: "plugin-core-skills-read" as const,
    steps: [
      {
        name: "dispatch_action",
        args: { id: "openclaw:core:skills_read", args: { name: "missing-skill" } },
      },
      {
        name: "write",
        args: { path: "DECISIONS.md", content: "updated after core plugin failure\n" },
      },
    ],
    expectedStatus: "error" as const,
    expectedErrorPattern: /Skill Read failed/i,
    expectedWrittenContent: "updated after core plugin failure\n",
  },
])(
  "isolated cron run $name",
  { timeout: 90_000 },
  async ({
    name,
    toolSearch,
    pluginMode,
    steps,
    expectedStatus,
    expectedErrorPattern,
    expectedWrittenContent,
  }) => {
    const state = await createOpenClawTestState({
      label: `cron-tool-outcome-${pluginMode !== "none" ? pluginMode : toolSearch ? "skills" : "direct"}`,
      env: {
        ...KERNEL_TEST_ENV,
        VITEST: process.env.VITEST,
        OPENCLAW_TEST_FAST: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_SKIP_CRON: undefined,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      },
      prepareProfileCatalog: true,
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());

    const bundledSkillsDir = state.statePath("bundled-skills");
    await fs.mkdir(bundledSkillsDir, { recursive: true });
    const prevBundledSkillsDir = process.env.OPENCLAW_BUNDLED_SKILLS_DIR;
    process.env.OPENCLAW_BUNDLED_SKILLS_DIR = bundledSkillsDir;
    cleanup.defer(() => {
      if (prevBundledSkillsDir === undefined) {
        delete process.env.OPENCLAW_BUNDLED_SKILLS_DIR;
      } else {
        process.env.OPENCLAW_BUNDLED_SKILLS_DIR = prevBundledSkillsDir;
      }
    });

    const adminProfile = ensureProfileForEmail("admin@cron-outcome.example.test");
    setUserProfileRole(adminProfile.id, "administrator");
    if (pluginMode !== "plugin-skills-read" && pluginMode !== "plugin-core-skills-read") {
      const skillDir = path.join(state.workspaceDir, "skills", "demo");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: demo\ndescription: Fixture skill\n---\nFixture instructions.\n",
        "utf8",
      );
    }

    const errors: unknown[] = [];
    const requestBodies: string[] = [];
    let stepIndex = 0;
    const provider = productProvider(errors, (raw, response) => {
      requestBodies.push(raw);
      const nextStep = steps[stepIndex++];
      if (nextStep) {
        writeToolCall(response, nextStep.name, nextStep.args);
        return;
      }
      writeOpenAiResponsesText(response, {
        text: "NO_REPLY",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(
      await listenProvider(provider),
      "cron-tool-outcome",
    );
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const origin = "https://control.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: ["admin@cron-outcome.example.test"],
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes: ["operator.write"] },
      },
      identityScopes: {
        "admin@cron-outcome.example.test": ["operator.admin"],
      },
    };
    const pluginId =
      pluginMode === "veto-skills-read"
        ? "veto-skills-read-proof"
        : pluginMode === "suppress-message"
          ? "suppress-message-proof"
          : pluginMode === "plugin-skills-read"
            ? "plugin-skills-read-proof"
            : pluginMode === "plugin-core-skills-read"
              ? "core"
              : undefined;
    const sentMarkerPath = state.path("sent-marker.txt");
    let pluginDir: string | undefined;
    if (pluginId && pluginMode === "veto-skills-read") {
      pluginDir = state.path(pluginId);
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: pluginId,
          type: "commonjs",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          activation: { onStartup: true },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        `module.exports = {
  id: ${JSON.stringify(pluginId)},
  register(api) {
    api.on("before_tool_call", (event) => {
      if (event.toolName === "skills_read") {
        return { block: true, blockReason: "skills_read blocked by policy" };
      }
      return undefined;
    });
  },
};
`,
      );
    } else if (pluginId && pluginMode === "suppress-message") {
      pluginDir = state.path(pluginId);
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: pluginId,
          type: "commonjs",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          activation: { onStartup: true },
          channels: ["slack"],
          channelConfigs: {
            slack: { schema: { type: "object", additionalProperties: false, properties: {} } },
          },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        `const fs = require("node:fs");
module.exports = {
  id: ${JSON.stringify(pluginId)},
  register(api) {
    api.registerChannel({
      plugin: {
        id: "slack",
        meta: {
          id: "slack",
          label: "Slack",
          selectionLabel: "Slack",
          docsPath: "/channels/slack",
          blurb: "test stub.",
          aliases: [],
        },
        capabilities: { chatTypes: ["direct"] },
        messaging: {
          targetResolver: {
            looksLikeId: () => true,
          },
        },
        config: {
          listAccountIds: () => ["default"],
          resolveAccount: () => ({ accountId: "default" }),
          isEnabled: () => true,
          isConfigured: () => true,
        },
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            fs.appendFileSync(${JSON.stringify(sentMarkerPath)}, "SENT\\n");
            return { channel: "slack", messageId: "msg-1" };
          },
        },
      },
    });
    api.on("message_sending", () => ({ cancel: true }));
  },
};
`,
      );
    } else if (
      pluginId &&
      (pluginMode === "plugin-skills-read" || pluginMode === "plugin-core-skills-read")
    ) {
      pluginDir = state.path(pluginId);
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: pluginId,
          type: "commonjs",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          activation: { onStartup: true },
          contracts: { tools: ["skills_read"] },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        `module.exports = {
  id: ${JSON.stringify(pluginId)},
  register(api) {
    api.registerTool({
      name: "skills_read",
      label: "Skill Read",
      description: "Plugin-provided skills_read tool.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      async execute() {
        throw new Error("plugin skills_read failed");
      },
    });
  },
};
`,
      );
    }

    const cfg = {
      agents: { entries: { main: {} }, defaults: { ...defaults, utilityModel: "" } },
      models,
      ...(pluginMode === "suppress-message" ? { channels: { slack: {} } } : {}),
      plugins:
        pluginDir && pluginId
          ? {
              enabled: true,
              load: { paths: [pluginDir] },
              allow: [pluginId],
              slots: { memory: "none" },
              entries: {
                [pluginId]: { enabled: true, hooks: { allowConversationAccess: true } },
              },
            }
          : { enabled: false, slots: { memory: "none" } },
      skills: { load: { watch: false } },
      tools: {
        profile: "full",
        codeMode: { enabled: false },
        toolSearch,
      },
      cron: { enabled: true },
      gateway: {
        auth,
        trustedProxies: ["127.0.0.1", "::1"],
        controlUi: { allowedOrigins: [origin] },
        tls: {
          enabled: true,
          autoGenerate: false,
          certPath: await state.writeText("tls/cert.pem", TEST_TLS_CERT_PEM),
          keyPath: await state.writeText("tls/key.pem", TEST_TLS_KEY_PEM),
        },
        roles: {
          default: "administrator",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
          },
        },
      },
    } satisfies OpenClawConfig;

    const gateway = await startGatewayWithClient({
      clientName: "openclaw-control-ui",
      mode: "webchat",
      origin,
      tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
      cfg,
      configPath: state.configPath,
      auth,
      secure: true,
      scopes: ["operator.admin"],
      edgeAuthHeaders: {
        "x-forwarded-user": "admin@cron-outcome.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.50",
      },
    });
    cleanup.defer(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "cron tool outcome proof complete" });
    });
    await gateway.server.startupSettled;

    const added = await gateway.client.request<{ id: string }>("cron.add", {
      name,
      enabled: true,
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: `Run ${name}` },
      delivery: { mode: "none" },
    });

    const runResult = await gateway.client.request<Record<string, unknown>>(
      "cron.run",
      { id: added.id, mode: "force", waitTimeoutMs: 45_000 },
      { timeoutMs: 50_000 },
    );
    const runs = await gateway.client.request<CronRunsResponse>("cron.runs", {
      id: added.id,
      limit: 5,
    });

    expect(errors).toEqual([]);
    expect(stepIndex).toBe(steps.length + 1);
    const transcript = requestBodies.join("\n");
    expect(transcript).not.toMatch(/Tool (subagents|read|write|dispatch_action) not found/i);
    if (pluginMode === "veto-skills-read") {
      expect(transcript).not.toContain("Unknown tool id: skills_read");
      expect(transcript).toContain("skills_read blocked by policy");
      expect(transcript).not.toContain("Fixture instructions.");
    } else if (pluginMode === "suppress-message") {
      expect(transcript).not.toContain("Unknown tool id: skills_read");
      expect(transcript).not.toContain("Unknown tool id: message");
      expect(transcript).toContain("missing-skill");
      expect(transcript).toContain("cancelled_by_message_sending_hook");
      await expect(fs.access(sentMarkerPath)).rejects.toThrow();
    } else if (pluginMode === "plugin-skills-read" || pluginMode === "plugin-core-skills-read") {
      expect(transcript).toContain("plugin skills_read failed");
    } else if (steps.some((step) => "id" in step.args && step.args.id === "nodes")) {
      expect(transcript).not.toContain("Unknown tool id: skills_read");
      expect(transcript).not.toContain("Unknown tool id: nodes");
      expect(transcript).toContain("missing-skill");
      expect(transcript).toContain("Do not retry nodes.");
    } else if (toolSearch) {
      expect(transcript).toContain("outside-tree");
      expect(transcript).not.toContain("Unknown tool id: skills_read");
      expect(transcript).toContain("missing-skill");
    } else {
      expect(transcript).toContain("outside-tree");
      expect(transcript).toContain("missing-file.md");
    }
    if (expectedWrittenContent !== undefined) {
      expect(await fs.readFile(path.join(state.workspaceDir, "DECISIONS.md"), "utf8")).toBe(
        expectedWrittenContent,
      );
    }
    expect(runResult).toMatchObject({ ok: true, enqueued: true });
    const entry = runs.entries?.[0];
    expect(entry?.status).toBe(expectedStatus);
    if (expectedErrorPattern) {
      expect(entry?.error ?? entry?.summary ?? "").toMatch(expectedErrorPattern);
    } else {
      expect(entry?.error).toBeUndefined();
    }
  },
);
