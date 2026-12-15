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
  },
  {
    name: "preserves ok outcome when direct read failure follows direct subagents failure before write",
    toolSearch: false,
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
  },
])(
  "isolated cron run $name",
  { timeout: 90_000 },
  async ({ name, toolSearch, steps, expectedStatus, expectedErrorPattern }) => {
    const state = await createOpenClawTestState({
      label: `cron-tool-outcome-${toolSearch ? "skills" : "direct"}`,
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
    const skillDir = path.join(state.workspaceDir, "skills", "demo");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: Fixture skill\n---\nFixture instructions.\n",
      "utf8",
    );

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
    const cfg = {
      agents: { entries: { main: {} }, defaults: { ...defaults, utilityModel: "" } },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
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
    expect(transcript).toContain("outside-tree");
    if (toolSearch) {
      expect(transcript).not.toContain("Unknown tool id: skills_read");
      expect(transcript).toContain("missing-skill");
    } else {
      expect(transcript).toContain("missing-file.md");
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
