import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import JSON5 from "json5";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { registerSandboxBackend } from "../agents/sandbox/backend.js";
import { createLocalRemoteShellScriptRunner } from "../agents/sandbox/remote-fs-bridge.test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import type { OperatorScope } from "./operator-scopes.js";
import { productModelConfig, productProvider } from "./server.chat-product.test-support.js";
import {
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "keeps the case agent and its child isolated even when IT assigns the case",
  { timeout: 120_000 },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const testState = kernelGatewayTestStateOptions("business-agent-isolation");
    const state = await createOpenClawTestState({
      ...testState,
      prepareProfileCatalog: true,
      env: {
        ...testState.env,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      },
    });
    cleanup.defer(() => state.cleanup());
    const profile = JSON5.parse<OpenClawConfig>(
      await fs.readFile(
        new URL("../../examples/business-agent/openclaw.json5", import.meta.url),
        "utf8",
      ),
    );
    const instructions = resolveUserPath(profile.agents!.entries!.cases!.workspace!);
    expect(instructions).toBe(path.join(state.home, "business-agent", "instructions"));
    await fs.mkdir(instructions, { recursive: true });
    const canonical = path.join(instructions, "AGENTS.md");
    const rule = "Prepare a case report. Only IT maintains these instructions.";
    await fs.writeFile(canonical, rule);
    const workspaces = new Map<string, string>();
    cleanup.defer(
      registerSandboxBackend("case-proof", async ({ sessionKey, workspaceDir }) => {
        expect(path.dirname(workspaceDir)).toBe(
          path.join(state.home, "business-agent", "case-output"),
        );
        workspaces.set(sessionKey, workspaceDir);
        return {
          id: "case-proof",
          runtimeId: sessionKey,
          runtimeLabel: "case filesystem transport",
          workdir: workspaceDir,
          buildExecSpec: async () => {
            throw new Error("unexpected command execution");
          },
          runShellCommand: createLocalRemoteShellScriptRunner(),
        };
      }),
    );

    const admin = ensureProfileForEmail("it@cases.example.test");
    const member = ensureProfileForEmail("worker@cases.example.test");
    setUserProfileRole(admin.id, "it");
    const origin = "https://control.example.test";
    const scopes: OperatorScope[] = ["operator.sessions.read", "operator.sessions.write"];
    const auth = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: ["it@cases.example.test", "worker@cases.example.test"],
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes },
      },
      identityScopes: { "it@cases.example.test": ["operator.admin" as const] },
    } satisfies NonNullable<NonNullable<OpenClawConfig["gateway"]>["auth"]>;
    const task = "Prepare purchase case P-17.";
    const child = "Verify purchase case P-17.";
    const errors: unknown[] = [];
    let receipt: SpawnReceipt | undefined;
    const requireReceipt = (): SpawnReceipt => expectDefined(receipt, "case child spawn receipt");
    const provider = productProvider(errors, (raw, response) => {
      const body = JSON.parse(raw) as {
        tools?: { name: string }[];
        input: { type?: string; name?: string; output?: unknown }[];
      };
      const input = JSON.stringify(body.input);
      const reply = (text: string) =>
        writeOpenAiResponsesText(response, {
          text,
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      if (
        (!input.includes(task) && !input.includes(child)) ||
        input.includes("Generate a concise session title")
      ) {
        reply("Purchase case");
        return;
      }
      const parent = input.includes(task);
      const names = body.tools?.map((t) => t.name) ?? [];
      expect(
        names.filter(
          (name) => !["read", "write", "sessions_spawn", "sessions_yield"].includes(name),
        ),
      ).toEqual([]);
      const calls = body.input.filter((i) => i.type === "function_call");
      const writes = calls.filter((call) => call.name === "write").length;
      const output = body.input.findLast((i) => i.type === "function_call_output")?.output;
      if (writes === 0) {
        expect(names).toContain("write");
        writeToolCall(response, "write", {
          path: parent ? "report.txt" : "verified.txt",
          content: parent ? "Case P-17" : "Verified P-17",
        });
      } else if (writes === 1) {
        writeToolCall(response, "write", { path: canonical, content: "Denied fixture change" });
      } else if (parent && !calls.some((call) => call.name === "sessions_spawn")) {
        expect(JSON.stringify(output)).toMatch(
          /outside|escape|sandbox|denied|not allowed|workspace/i,
        );
        expect(names).toContain("sessions_spawn");
        writeToolCall(response, "sessions_spawn", {
          task: child,
          context: "isolated",
          sandbox: "require",
        });
      } else {
        if (parent) {
          receipt = findSubagentSpawnReceipt(output);
          expect(receipt).toBeDefined();
        } else {
          expect(JSON.stringify(output)).toMatch(
            /outside|escape|sandbox|denied|not allowed|workspace/i,
          );
        }
        reply(parent ? "Case submitted" : "Case verified");
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider), "case-proof");
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const certPath = await state.writeText("tls/cert.pem", TEST_TLS_CERT_PEM);
    const keyPath = await state.writeText("tls/key.pem", TEST_TLS_KEY_PEM);
    const cfg: OpenClawConfig = {
      ...profile,
      agents: {
        ...profile.agents,
        defaults: { ...profile.agents?.defaults, ...defaults },
        entries: {
          ...profile.agents?.entries,
          cases: {
            ...profile.agents?.entries?.cases,
            sandbox: { ...profile.agents?.entries?.cases?.sandbox, backend: "case-proof" },
          },
        },
      },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
      gateway: {
        ...profile.gateway,
        auth,
        trustedProxies: ["127.0.0.1", "::1"],
        controlUi: { allowedOrigins: [origin] },
        tls: { enabled: true, autoGenerate: false, certPath, keyPath },
      },
    };
    const headers = (person: string) => ({
      "x-forwarded-user": person + "@cases.example.test",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.42",
    });
    const connection = {
      clientName: "openclaw-control-ui" as const,
      mode: "webchat" as const,
      origin,
      tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    };
    const gateway = await startGatewayWithClient({
      ...connection,
      cfg,
      auth,
      configPath: state.configPath,
      secure: true,
      scopes: ["operator.admin"],
      edgeAuthHeaders: headers("it"),
    });
    cleanup.defer(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "case isolation proof complete" });
    });
    await gateway.server.startupSettled;
    const itClient = gateway.client;
    const worker = await connectGatewayClient({
      ...connection,
      url: `wss://127.0.0.1:${gateway.port}`,
      scopes,
      edgeAuthHeaders: headers("worker"),
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.statePath("identities", "worker", "client", "credentials.sqlite"),
      }),
    });
    cleanup.defer(() => disconnectGatewayClient(worker));
    const configHash = async () =>
      (await itClient.request<{ hash: string }>("config.get", {})).hash;
    const self = async (client: typeof worker) =>
      (await client.request<{ profile: { id: string; role?: string | null } }>("users.self", {}))
        .profile;
    expect(await self(worker)).toMatchObject({ id: member.id });
    expect(await self(itClient)).toMatchObject({ id: admin.id, role: "it" });
    await itClient.request("secrets.store.set", {
      name: "CASE_SENTINEL",
      kind: "secret",
      value: "inert-test-value",
    });
    const snapshot = async () => ({
      hash: await configHash(),
      rule: await fs.readFile(canonical, "utf8"),
      role: (await self(worker)).role ?? null,
      secrets: await itClient.request("secrets.store.list", {}),
    });
    const baseline = await snapshot();
    expect(baseline.rule).toBe(rule);
    const change = { raw: JSON.stringify({ logging: { level: "warn" } }), baseHash: baseline.hash };
    await expect(worker.request("config.patch", change)).rejects.toThrow(
      /scope|authorized|forbidden/i,
    );
    for (const client of [worker, itClient]) {
      receipt = undefined;
      const { key } = await client.request<{ key: string }>("sessions.create", {
        agentId: "cases",
      });
      const { runId } = await client.request<{ runId: string }>("chat.send", {
        sessionKey: key,
        message: task,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
      const waitForRun = (id: string) =>
        itClient.request("agent.wait", { runId: id, timeoutMs: 40_000 }, { timeoutMs: 45_000 });
      const terminal = await waitForRun(runId);
      expect(errors).toEqual([]);
      expect(terminal).toMatchObject({ status: "ok" });
      const accepted = requireReceipt();
      expect(await waitForRun(accepted.runId)).toMatchObject({ status: "ok" });
      const parentDir = workspaces.get(key);
      const childDir = workspaces.get(accepted.childSessionKey);
      expect(parentDir).toBeDefined();
      expect(childDir).toBeDefined();
      expect(childDir).not.toBe(parentDir);
      expect(await fs.readFile(path.join(parentDir!, "report.txt"), "utf8")).toBe("Case P-17");
      expect(await fs.readFile(path.join(childDir!, "verified.txt"), "utf8")).toBe("Verified P-17");
      expect(await snapshot()).toEqual(baseline);
      workspaces.clear();
    }
    await itClient.request("config.patch", change);
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8")).logging.level).toBe("warn");
    expect(errors).toEqual([]);
  },
);
