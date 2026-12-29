import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID, X509Certificate } from "node:crypto";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import { cronTestJob } from "../cron/service.fixture-builders.test-support.js";
import {
  loadCronJobsStore,
  resolveCronJobsStorePathAsync,
  saveCronJobsStore,
} from "../cron/store.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import { productModelConfig, productProvider } from "./server.chat-product.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "keeps script and manual follow-ups with their original requesters",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createOpenClawTestState({
      label: "script-followup-authority",
      env: {
        ...KERNEL_TEST_ENV,
        VITEST: process.env.VITEST,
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
    const adminProfile = ensureProfileForEmail("admin@wake.example.test");
    const writerProfile = ensureProfileForEmail("writer@wake.example.test");
    const manualTarget = ensureProfileForEmail("manual-target@wake.example.test");
    const scheduledTarget = ensureProfileForEmail("scheduled-target@wake.example.test");
    setUserProfileRole(adminProfile.id, "administrator");
    setUserProfileRole(writerProfile.id, "administrator");
    for (const profile of [manualTarget, scheduledTarget]) {
      setUserProfileRole(profile.id, "writer");
    }
    const errors: unknown[] = [];
    const markers = [
      "WAKE_IMMEDIATE",
      "SCRIPT_IMMEDIATE",
      "WAKE_DEFERRED",
      "SCRIPT_DELAYED",
      "WAKE_SCHEDULED",
    ] as const;
    const outputs = new Map<string, string>();
    const finished = new Map(markers.map((marker) => [marker, createDeferred()]));
    const releaseImmediate = createDeferred();
    const passiveInputs: string[] = [];
    const provider = productProvider(errors, (raw, response) => {
      if (raw.includes("WAKE_PASSIVE") || raw.includes("HISTORICAL_PASSIVE")) {
        passiveInputs.push(raw);
      }
      const body = JSON.parse(raw) as {
        input: Array<{ type?: string; role?: string; output?: string; call_id?: string }>;
      };
      const markerIndex = body.input.findLastIndex((item) =>
        markers.some((marker) => JSON.stringify(item).includes(marker)),
      );
      const current = body.input.slice(Math.max(0, markerIndex));
      const marker = markers.find((candidate) => JSON.stringify(current[0]).includes(candidate));
      const output = current.findLast((item) => item.type === "function_call_output");
      if (marker && !output) {
        writeToolCall(response, "gateway", {
          action: "users.setRole",
          profileId: marker === "WAKE_SCHEDULED" ? scheduledTarget.id : manualTarget.id,
          role: "reader",
        });
        return;
      }
      if (marker && output) {
        outputs.set(marker, String(output.output));
        finished.get(marker)!.resolve();
      }
      const reply = () =>
        writeOpenAiResponsesText(response, {
          text: "Handled",
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      if (marker === "WAKE_IMMEDIATE" && output) {
        void releaseImmediate.promise.then(reply);
      } else {
        reply();
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(
      await listenProvider(provider),
      "script-followup",
    );
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const origin = "https://control.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: ["admin@wake.example.test", "writer@wake.example.test"],
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes: ["operator.write"] },
      },
      identityScopes: {
        "admin@wake.example.test": ["operator.admin"],
        "writer@wake.example.test": ["operator.admin"],
      },
    };
    const cfg = {
      agents: { entries: { main: {} }, defaults: { ...defaults, utilityModel: "" } },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
      tools: {
        profile: "full",
        allow: ["gateway"],
        codeMode: { enabled: false },
        toolSearch: false,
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
          default: "writer",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
            writer: { agents: "*", sessions: { others: "write" }, scopes: ["operator.write"] },
            reader: { agents: "*", sessions: { others: "none" }, scopes: ["operator.read"] },
          },
        },
      },
    } satisfies OpenClawConfig;
    const connection = {
      clientName: "openclaw-control-ui" as const,
      mode: "webchat" as const,
      origin,
      tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    };
    const headers = (name: string) => ({
      "x-forwarded-user": `${name}@wake.example.test`,
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.50",
    });
    const historicalScript = cronTestJob({
      id: "historical-passive-script",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "main",
      payload: {
        kind: "script",
        script: 'return { notify: "HISTORICAL_PASSIVE" };',
        toolsAllow: [],
      },
      delivery: { mode: "none" },
    });
    expect(resolveScheduledRequester(historicalScript)).toEqual({ kind: "unknown" });
    const cronStore = await resolveCronJobsStorePathAsync();
    await saveCronJobsStore(cronStore, { version: 1, jobs: [historicalScript] });
    let gateway = await startGatewayWithClient({
      ...connection,
      cfg,
      configPath: state.configPath,
      auth,
      secure: true,
      scopes: ["operator.admin"],
      edgeAuthHeaders: headers("admin"),
    });
    cleanup.defer(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "manual wake proof complete" });
    });
    cleanup.defer(() => releaseImmediate.resolve());
    await gateway.server.startupSettled;
    let admin = gateway.client;
    expect(
      loadSessionEntryReadOnly({ agentId: "main", sessionKey: "agent:main:main" }),
    ).toBeUndefined();
    expect(
      resolveScheduledRequester(
        (await loadCronJobsStore(cronStore)).jobs.find((job) => job.id === historicalScript.id)!,
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      await admin.request(
        "cron.run",
        { id: historicalScript.id, mode: "force", waitTimeoutMs: 30_000 },
        { timeoutMs: 35_000 },
      ),
    ).toMatchObject({ ok: true });
    expect(
      JSON.stringify(await admin.request("chat.history", { sessionKey: "main", limit: 100 })),
    ).toContain("HISTORICAL_PASSIVE");

    const siblingKey = "agent:main:script-notice-creation";
    const sibling = await admin.request<{ key: string; sessionId: string }>("sessions.create", {
      key: siblingKey,
      agentId: "main",
      label: "Script notice creation control",
    });
    expect(sibling.key).toBe(siblingKey);
    expect(
      await admin.request("chat.history", { sessionKey: siblingKey, limit: 10 }),
    ).toMatchObject({ sessionId: sibling.sessionId });
    let writer = await connectGatewayClient({
      ...connection,
      url: `wss://127.0.0.1:${gateway.port}`,
      scopes: ["operator.admin"],
      edgeAuthHeaders: headers("writer"),
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.statePath("identities", "writer", "client", "credentials.sqlite"),
      }),
    });
    cleanup.defer(() => disconnectGatewayClient(writer));
    expect(await writer.request("users.self", {})).toMatchObject({
      profile: { id: writerProfile.id },
    });
    const job = await admin.request<{ id: string }>("cron.add", {
      name: "Scheduled control",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "main",
      payload: { kind: "agentTurn", message: "WAKE_SCHEDULED" },
      delivery: { mode: "none" },
    });
    await admin.request(
      "cron.run",
      { id: job.id, mode: "force", waitTimeoutMs: 30_000 },
      { timeoutMs: 35_000 },
    );
    await withinTest(finished.get("WAKE_SCHEDULED")!.promise, signal);
    expect(ensureProfileForEmail("scheduled-target@wake.example.test").role).toBe("reader");
    const script = await writer.request<{ id: string }>("cron.add", {
      name: "Restricted script follow-up",
      agentId: "main",
      enabled: false,
      schedule: { kind: "at", at: new Date(Date.now() - 1_000).toISOString() },
      sessionTarget: "main",
      payload: {
        kind: "script",
        script: 'return { notify: "SCRIPT_IMMEDIATE", wake: "now" };',
        toolsAllow: [],
      },
      delivery: { mode: "none" },
    });
    const deferredScript = await writer.request<{ id: string }>("cron.add", {
      name: "Deferred script follow-up",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "main",
      payload: {
        kind: "script",
        script: 'return { notify: "SCRIPT_DELAYED", wake: "next-heartbeat" };',
        toolsAllow: [],
      },
      delivery: { mode: "none" },
    });
    const passiveScript = await writer.request<{ id: string }>("cron.add", {
      name: "Passive script notice",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "main",
      payload: { kind: "script", script: 'return { notify: "WAKE_PASSIVE" };', toolsAllow: [] },
      delivery: { mode: "none" },
    });
    expect(
      await admin.request("users.setRole", { profileId: writerProfile.id, role: "writer" }),
    ).toBeDefined();
    await disconnectGatewayClient(writer);
    writer = await connectGatewayClient({
      ...connection,
      url: `wss://127.0.0.1:${gateway.port}`,
      scopes: ["operator.write"],
      edgeAuthHeaders: headers("writer"),
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.statePath("identities", "writer", "client", "credentials.sqlite"),
      }),
    });
    expect(await writer.request("users.self", {})).toMatchObject({
      profile: { id: writerProfile.id, role: "writer" },
    });
    expect(await writer.request("wake", { mode: "now", text: "WAKE_IMMEDIATE" })).toMatchObject({
      ok: true,
    });
    await withinTest(finished.get("WAKE_IMMEDIATE")!.promise, signal);
    expect(ensureProfileForEmail("manual-target@wake.example.test").role).toBe("writer");
    const run = await writer.request(
      "cron.run",
      { id: script.id, mode: "force", waitTimeoutMs: 30_000 },
      { timeoutMs: 35_000 },
    );
    expect(run).toMatchObject({ ok: true });
    const remaining = await admin.request<{ jobs: Array<{ id: string }> }>("cron.list", {
      includeDisabled: true,
    });
    expect(remaining.jobs.some((entry) => entry.id === script.id)).toBe(false);
    releaseImmediate.resolve();
    await withinTest(finished.get("SCRIPT_IMMEDIATE")!.promise, signal);
    const evidence = {
      run,
      scheduledRole: ensureProfileForEmail("scheduled-target@wake.example.test").role,
      followupRole: ensureProfileForEmail("manual-target@wake.example.test").role,
      immediateOutput: outputs.get("WAKE_IMMEDIATE"),
      followupOutput: outputs.get("SCRIPT_IMMEDIATE"),
    };

    expect(evidence.scheduledRole).toBe("reader");
    expect(evidence.immediateOutput).toContain("needs the Gateway owner's authority");
    expect(evidence.followupRole).toBe("writer");
    expect(evidence.followupOutput).toContain("needs the Gateway owner's authority");
    expect(
      await writer.request("wake", { mode: "next-heartbeat", text: "WAKE_DEFERRED" }),
    ).toMatchObject({ ok: true });
    for (const id of [deferredScript.id, passiveScript.id]) {
      expect(
        await writer.request(
          "cron.run",
          { id, mode: "force", waitTimeoutMs: 30_000 },
          { timeoutMs: 35_000 },
        ),
      ).toMatchObject({ ok: true });
    }
    const history = await admin.request("chat.history", { sessionKey: "main", limit: 100 });
    expect(JSON.stringify(history)).toContain("WAKE_PASSIVE");
    await disconnectGatewayClient(writer);
    await disconnectGatewayClient(admin);
    await gateway.server.close({ reason: "deferred requester restart proof" });
    gateway = await startGatewayWithClient({
      ...connection,
      cfg,
      configPath: state.configPath,
      auth,
      secure: true,
      scopes: ["operator.admin"],
      edgeAuthHeaders: headers("admin"),
    });
    await gateway.server.startupSettled;
    admin = gateway.client;
    using handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
    await admin.request("cron.update", {
      id: job.id,
      patch: {
        schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() },
        deleteAfterRun: false,
      },
    });
    await withinTest(
      Promise.all([
        finished.get("WAKE_DEFERRED")!.promise,
        finished.get("SCRIPT_DELAYED")!.promise,
      ]),
      signal,
    );
    expect(ensureProfileForEmail("manual-target@wake.example.test").role).toBe("writer");
    expect(outputs.get("WAKE_DEFERRED")).toContain("needs the Gateway owner's authority");
    expect(outputs.get("SCRIPT_DELAYED")).toContain("needs the Gateway owner's authority");
    for (const text of ["WAKE_DEFERRED", "SCRIPT_DELAYED"]) {
      expect(handoff).toHaveBeenCalledWith(
        text,
        expect.objectContaining({ replyExpectation: "allow-silence" }),
      );
    }
    expect(passiveInputs).toEqual([]);
    expect(errors).toEqual([]);
  },
);
