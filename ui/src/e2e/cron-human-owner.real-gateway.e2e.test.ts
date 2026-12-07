import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import { summarizeMockInferenceRequest } from "../../../scripts/e2e/lib/mock-inference-facts.ts";
import { cronRunLogEntryToDetail } from "../../../src/cron/run-history-detail.ts";
import { loadCronStore, saveCronStore } from "../../../src/cron/store.ts";
import { recordCronRun } from "../../../src/cron/store/run-history.ts";
import type { CronStoredJob } from "../../../src/cron/types.ts";
import { writeToolCall } from "../../../src/gateway/gateway-provider-fixture.test-support.ts";
import { closeOpenClawStateDatabaseForTest } from "../../../src/state/openclaw-state-db.ts";
import { connectUserModelAccount } from "../../../src/state/user-model-accounts.ts";
import {
  setDisplayName,
  setUserProfileRole,
} from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import { withEnvAsync } from "../../../src/test-utils/env.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import type { CronJob } from "../api/types.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { selectChatModel, selectPickerValue } from "../test-helpers/select-picker-e2e.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";
import { openAutomation } from "./cron-fixtures.test-support.ts";
import { createGatewayProxy, gatewayProxyRoute } from "./gateway-proxy.test-support.ts";

let readOwnerProfile: string;
let readAdminProfile: string;
let readProofDir: string | undefined;
const readUrls: string[] = [];
const readSuite = createControlUiE2eSuite({
  name: "Cron-only owner reads through the real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "cron-owner-reads",
      env: { VITEST: undefined, OPENCLAW_TEST_MINIMAL_GATEWAY: undefined },
      config: {
        gateway: {
          controlUi: { enabled: true },
          trustedProxies: ["127.0.0.1", "::1"],
          auth: {
            mode: "trusted-proxy",
            trustedProxy: {
              allowLoopback: true,
              allowUsers: ["roy@example.test", "steve@example.test"],
              userHeader: "x-forwarded-user",
              requiredHeaders: ["x-forwarded-proto"],
              deviceAutoApprove: {
                enabled: true,
                scopes: [
                  "operator.admin",
                  "operator.read",
                  "operator.cron",
                  "operator.sessions.write",
                ],
              },
            },
            identityScopes: {
              "roy@example.test": ["operator.cron", "operator.sessions.write"],
              "steve@example.test": ["operator.admin"],
            },
          },
        },
        plugins: { allow: [] },
        cron: { enabled: false },
      },
    });
    readProofDir =
      process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
        ? createControlUiE2eArtifactDir("cron-owner-reads")
        : undefined;
    const servers: ViteDevServer[] = [];
    const close = () =>
      runQaGatewayFixture(
        async () => {
          if (readProofDir) {
            await writeFile(path.join(readProofDir, "gateway.log"), owner.logs());
          }
        },
        ...servers.map((server) => () => server.close()),
        () => owner.cleanup(),
      );
    try {
      readOwnerProfile = ensureProfileForEmail("roy@example.test", { env: owner.env }).id;
      readAdminProfile = ensureProfileForEmail("steve@example.test", { env: owner.env }).id;
      setDisplayName(readOwnerProfile, "Roy Owner", { env: owner.env });
      setDisplayName(readAdminProfile, "Steve Administrator", { env: owner.env });
      for (const [email, scopes] of [
        ["roy@example.test", "operator.cron,operator.sessions.write"],
        ["steve@example.test", "operator.admin"],
        ["steve@example.test", "operator.read"],
      ]) {
        const route = gatewayProxyRoute(owner.port, email!);
        const server = await createGatewayProxy(owner.state.workspaceDir, {
          "/": { ...route, headers: { ...route.headers, "x-openclaw-scopes": scopes! } },
        });
        servers.push(server);
        await server.listen();
        readUrls.push(server.resolvedUrls!.local[0]!);
      }
      await withEnvAsync(owner.state.envVars, async () => {
        const storeKey = path.join(owner.stateDir, "cron/jobs.json");
        const jobs: CronStoredJob[] = [
          ["owner-garden", "My garden reminder", readOwnerProfile],
          ["foreign-garden", "Private garden reminder", readAdminProfile],
        ].map(([id, name, ownerProfileId]) => ({
          id: id!,
          name: name!,
          ownerProfileId,
          pendingOwnerProfileId: id === "foreign-garden" ? readOwnerProfile : undefined,
          agentId: "main",
          enabled: false,
          createdAtMs: 1,
          updatedAtMs: 1,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Check the garden." },
          delivery: { mode: "none" },
          state: {},
        }));
        try {
          await saveCronStore(storeKey, { version: 1, jobs });
          for (const jobId of ["owner-garden", "foreign-garden", "deleted-garden"]) {
            const ts = Date.now();
            await recordCronRun({
              storeKey,
              jobId,
              runId: jobId + "-run",
              startedAt: ts,
              endedAt: ts,
              status: "succeeded",
              detail: cronRunLogEntryToDetail(
                {
                  jobId,
                  runId: jobId + "-run",
                  ts,
                  action: "finished",
                  status: "ok",
                  summary: jobId + " history witness",
                },
                { storeKey },
              ),
            });
          }
        } finally {
          closeOpenClawStateDatabaseForTest();
        }
      });
      const config = JSON.parse(await readFile(owner.configPath, "utf8"));
      delete config.gateway.auth.token;
      config.gateway.controlUi.allowedOrigins = readUrls.map((url) => new URL(url).origin);
      await owner.state.writeConfig(config);
      await owner.startGateway();
      return { baseUrl: readUrls[0]!, close };
    } catch (error) {
      return runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

readSuite.define(() => {
  it("lists and opens only owned automations without broader read access", async () => {
    const context = await readSuite.newBrowserContext(createControlUiE2eContextOptions());
    const owner = await context.newPage();
    await owner.goto(new URL("automations?job=owner-garden", readUrls[0]).toString());
    await waitForControlUiGatewayReady(owner);
    expect(
      await evaluateControlUiContext(owner, (app) => app.gateway.snapshot.hello?.auth?.scopes),
    ).toEqual(["operator.cron", "operator.sessions.write"]);
    await rpc(owner, "cron.update", {
      id: "owner-garden",
      patch: { description: "Owner can edit" },
    });
    const observations: Record<string, unknown> = {};
    for (const [label, method, params] of [
      ["list", "cron.list", { includeDisabled: true, limit: 1 }],
      ["get own", "cron.get", { id: "owner-garden" }],
      ["runs own", "cron.runs", { id: "owner-garden" }],
      ["runs all", "cron.runs", { scope: "all" }],
      ["get foreign", "cron.get", { id: "foreign-garden" }],
      ["runs foreign", "cron.runs", { id: "foreign-garden" }],
      ["runs deleted", "cron.runs", { id: "deleted-garden" }],
      ["status", "cron.status", {}],
    ] as const) {
      observations[label] = await rpc(owner, method, params).catch((error: unknown) => ({
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    console.info("OWNER_READ_OBSERVATIONS", JSON.stringify(observations));
    if (readProofDir) {
      const artifacts = readProofDir;
      await writeFile(
        path.join(artifacts, "rpc-results.json"),
        JSON.stringify(observations, null, 2),
      );
      const content = owner
        .locator("openclaw-cron-page")
        .getByText(/view scheduled tasks|My garden reminder/)
        .first();
      const frame = await takeControlUiScreenshotFrame(owner, owner.locator("body"), [content], {
        viewport: { width: 1280, height: 900 },
        animations: "disabled",
      });
      await writeFile(path.join(artifacts, "owner-page.png"), frame.png);
    }
    expect(observations.list).toMatchObject({
      jobs: [{ id: "owner-garden" }],
      total: 1,
      hasMore: false,
    });
    expect(observations["get own"]).toMatchObject({ id: "owner-garden" });
    for (const label of ["runs own", "runs all"]) {
      expect(observations[label]).toMatchObject({ entries: [{ jobId: "owner-garden" }], total: 1 });
    }
    for (const label of ["get foreign", "runs foreign", "runs deleted"]) {
      expect(observations[label]).toMatchObject({
        error: expect.stringMatching(/not found|unknown cron job/i),
      });
    }
    expect(observations.status).toMatchObject({ error: expect.stringContaining("operator.read") });
    expect(
      await rpc(owner, "cron.list", { includeDisabled: true, compact: true, query: "Private" }),
    ).toMatchObject({ jobs: [], total: 0 });
    await openAutomation(owner, "owner-garden");
    expect(await owner.locator('.sidebar-automations a[href*="foreign-garden"]').count()).toBe(0);
    await owner.locator('[data-test-id="cron-edit"]').click();
    await owner.locator("fieldset.cron-editor").waitFor();
    const reader = await context.newPage();
    await reader.goto(new URL("automations", readUrls[2]).toString());
    await waitForControlUiGatewayReady(reader);
    expect(
      await evaluateControlUiContext(reader, (app) => app.gateway.snapshot.hello?.auth?.scopes),
    ).toEqual(["operator.read"]);
    expect(await rpc(reader, "cron.list", { includeDisabled: true })).toMatchObject({ total: 2 });
    expect(await rpc(reader, "cron.runs", { scope: "all" })).toMatchObject({ total: 3 });
    const admin = await context.newPage();
    await admin.goto(new URL("automations", readUrls[1]).toString());
    await waitForControlUiGatewayReady(admin);
    await rpc(admin, "cron.update", {
      id: "owner-garden",
      patch: { ownerProfileId: readAdminProfile },
    });
    expect(await rpc(owner, "cron.list", { includeDisabled: true })).toMatchObject({
      jobs: [],
      total: 0,
    });
    expect(await rpc(owner, "cron.runs", { scope: "all" })).toMatchObject({
      entries: [],
      total: 0,
    });
    await expect(rpc(owner, "cron.get", { id: "owner-garden" })).rejects.toThrow(
      /not found|unknown cron job/i,
    );
    await expect(rpc(owner, "cron.runs", { id: "owner-garden" })).rejects.toThrow(
      /not found|unknown cron job/i,
    );
  });
});

const people = [
  { name: "Administrator", email: "admin@example.test", role: "administrator" },
  { name: "Alice Owner", email: "alice@example.test", role: "member" },
  { name: "Bob Recipient", email: "bob@example.test", role: "member" },
];
let instance: OpenClawTestInstance;
const proxies: ViteDevServer[] = [];
const urls: string[] = [];
const profiles: string[] = [];
const handoffAccounts: string[] = [];
const handoffRequests: string[] = [];
const handoffPrompt = "Report the transfer garden witness.";
const providerAuthorizations: (string | undefined)[] = [];
const namingPrompt = "Every morning, check the water level in the fictional garden.";
const namingTitle = "Morning garden watering";
const namingModels: unknown[] = [];
let heldProviderResponse: ServerResponse | undefined;
const legacyRunKey = "agent:main:legacy-admin-run";
let legacyOperation: "model" | "cap" | "run" | undefined;
let legacyCalls = 0;
let legacyWitness = "";
const legacyModels: unknown[] = [];
const chatEditJobId = "legacy-chat-edit";
const chatEditRequest = "Change the morning garden reminder to check the soil first.";
const chatEditPrompt = "Check the soil before watering.";
const chatEditOriginalPrompt = "Check the water level in the garden.";
const chatEditFinished = "Finished checking the garden reminder.";
let chatEditToolResult: string | undefined;
const suite = createControlUiE2eSuite({
  name: "Human automation ownership through the real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void (async () => {
            if (request.method !== "POST" || request.url !== "/v1/responses") {
              request.resume();
              response.writeHead(404).end();
              return;
            }
            const body: {
              model?: unknown;
              input?: Array<{ type?: string; output?: string }>;
            } = JSON.parse((await buffer(request)).toString("utf8"));
            if (summarizeMockInferenceRequest(body).purpose === "activity-recap") {
              writeOpenAiResponsesText(response, {
                text: "Legacy automation execution completed.",
                messageId: "activity-recap-message",
                responseId: "activity-recap-response",
              });
              return;
            }
            if (JSON.stringify(body.input)?.includes(namingPrompt)) {
              namingModels.push(body.model);
              writeOpenAiResponsesText(response, {
                text: namingTitle,
                messageId: "garden-message",
                responseId: "garden-response",
              });
              return;
            }
            if (JSON.stringify(body.input)?.includes(chatEditRequest)) {
              const result = body.input?.findLast((item) => item.type === "function_call_output");
              if (!result) {
                writeToolCall(response, "automations", {
                  action: "update",
                  jobId: chatEditJobId,
                  job: { payload: { kind: "agentTurn", message: chatEditPrompt } },
                });
              } else {
                chatEditToolResult = result.output;
                writeOpenAiResponsesText(response, {
                  text: chatEditFinished,
                  messageId: "legacy-chat-edit-message",
                  responseId: "legacy-chat-edit-response",
                });
              }
              return;
            }
            if (JSON.stringify(body.input).includes(handoffPrompt)) {
              const account = people.findIndex(
                (_person, i) => request.headers.authorization === "Bearer synthetic-handoff-" + i,
              );
              handoffRequests.push(account === -1 ? "unexpected" : people[account]!.name);
              writeOpenAiResponsesText(response, {
                text: "Garden checked.",
                messageId: "handoff-witness",
                responseId: "handoff-result",
              });
              return;
            }
            providerAuthorizations.push(request.headers.authorization);
            if (legacyOperation) {
              legacyModels.push(body.model);
              if (legacyCalls++ === 0) {
                if (legacyOperation === "run") {
                  writeToolCall(response, "write", {
                    path: path.join(instance.state.workspaceDir, "legacy-bound", "executed.txt"),
                    content: legacyWitness,
                  });
                } else {
                  writeToolCall(response, "automations", {
                    action: "update",
                    jobId: "legacy-agent-edit",
                    job: {
                      payload:
                        legacyOperation === "model"
                          ? { model: "fixture/edited", fallbacks: ["fixture/echo"] }
                          : {
                              kind: "agentTurn",
                              message: "Write the execution witness after the prompt edit.",
                              toolsAllow: ["write"],
                            },
                    },
                  });
                }
              } else {
                writeOpenAiResponsesText(response, {
                  text: "Legacy automation " + legacyOperation + " completed.",
                  messageId: "legacy-message-" + legacyOperation,
                  responseId: "legacy-response-" + legacyOperation,
                });
              }
              return;
            }
            if (providerAuthorizations.length === 1) {
              writeToolCall(response, "write", {
                path: path.join(instance.state.workspaceDir, "before-transfer.txt"),
                content: "Authorized before transfer.",
              });
              return;
            }
            if (providerAuthorizations.length === 3) {
              heldProviderResponse = response;
              return;
            }
            writeOpenAiResponsesText(response, {
              text: "Synthetic owner execution completed.",
              messageId: "owner-message",
              responseId: "owner-response",
            });
          })().catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : undefined),
          );
        }),
    });
    const close = () =>
      runQaGatewayFixture(
        async () => {},
        ...proxies.map((proxy) => () => proxy.close()),
        () => instance?.cleanup(),
        async () => {
          provider.listener.closeAllConnections();
          await provider.releaseListener();
        },
        () => provider.claim.release(),
      );
    try {
      instance = await createOpenClawTestInstance({
        name: "cron-human-owner",
        env: {
          VITEST: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_SKIP_CRON: "0", // This suite asserts a real scheduled occurrence.
          // Keep the disposable loopback provider local, as in the quiet-automation fixture.
          NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost", "::1"]
            .filter(Boolean)
            .join(","),
          no_proxy: [process.env.no_proxy, "127.0.0.1", "localhost", "::1"]
            .filter(Boolean)
            .join(","),
        },
        config: {
          gateway: {
            controlUi: { enabled: true },
            trustedProxies: ["127.0.0.1", "::1"],
            auth: {
              mode: "trusted-proxy",
              trustedProxy: {
                allowLoopback: true,
                allowUsers: people.map((person) => person.email),
                userHeader: "x-forwarded-user",
                requiredHeaders: ["x-forwarded-proto"],
                deviceAutoApprove: {
                  enabled: true,
                  scopes: ["operator.admin", "operator.read", "operator.write"],
                },
              },
            },
            roles: {
              default: "member",
              definitions: {
                member: {
                  scopes: ["operator.read", "operator.write"],
                  agents: "*",
                  sessions: { others: "view", maxInvitedAccess: "send" },
                },
                administrator: {
                  scopes: ["operator.admin"],
                  agents: "*",
                  sessions: { others: "write" },
                },
              },
            },
          },
          cron: { enabled: true },
          plugins: { allow: [] },
          tools: { profile: "full", codeMode: false, toolSearch: false },
          agents: {
            defaults: {
              model: "fixture/echo",
              utilityModel: "fixture/edited",
              models: {
                "fixture/echo": { agentRuntime: { id: "openclaw" } },
                "fixture/edited": { agentRuntime: { id: "openclaw" } },
                "handoff/echo": { agentRuntime: { id: "openclaw" } },
              },
              skipBootstrap: true,
              skills: [],
            },
            entries: { main: { identity: { name: "Automation Test" } } },
          },
          models: {
            providers: {
              handoff: {
                api: "openai-responses",
                apiKey: "synthetic-shared-handoff",
                baseUrl: `http://127.0.0.1:${provider.claim.port}/v1`,
                request: { allowPrivateNetwork: true },
                models: [{ id: "echo", name: "Handoff fixture" }],
              },
              fixture: {
                api: "openai-responses",
                apiKey: "synthetic-owner-test",
                baseUrl: `http://127.0.0.1:${provider.claim.port}/v1`,
                request: { allowPrivateNetwork: true },
                models: [
                  { id: "echo", name: "Fixture" },
                  { id: "edited", name: "Edited fixture" },
                ],
              },
            },
          },
        },
      });
      for (const [index, person] of people.entries()) {
        const profile = ensureProfileForEmail(person.email, { env: instance.env });
        setDisplayName(profile.id, person.name, { env: instance.env });
        setUserProfileRole(profile.id, person.role, { env: instance.env });
        profiles.push(profile.id);
        handoffAccounts.push(
          connectUserModelAccount(
            {
              ownerProfileId: profile.id,
              credential: {
                type: "api_key",
                provider: "handoff",
                key: "synthetic-handoff-" + index,
              },
              assertCurrent() {},
            },
            { env: instance.env },
          ).authProfileId,
        );
        const proxy = await createGatewayProxy(instance.state.workspaceDir, {
          "/": gatewayProxyRoute(instance.port, person.email, "192.0.2." + (10 + index)),
        });
        proxies.push(proxy);
        await proxy.listen();
        const url = proxy.resolvedUrls?.local[0];
        if (!url) {
          throw new Error("Identity proxy did not expose a URL");
        }
        urls.push(url);
      }
      // Seed historical definitions through the store owner before the isolated
      // Gateway starts. No runtime authority or management decision is mocked.
      await withEnvAsync(instance.state.envVars, async () => {
        const jobs: CronStoredJob[] = ["legacy-ui-edit", "legacy-agent-edit"].map(
          (id): CronStoredJob => ({
            id,
            name: id,
            agentId: "main",
            ownerProfileId: profiles[0],
            enabled: false,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: `session:${legacyRunKey}`,
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              message: "Write the execution witness.",
              model: "fixture/echo",
              toolsAllow: ["write"],
            },
            scheduledToolPolicy: { version: 1, mode: "trusted" },
            delivery: { mode: "none" },
            state: {},
          }),
        );
        try {
          jobs.push({
            id: chatEditJobId,
            name: "Morning garden reminder",
            agentId: "main",
            ownerProfileId: profiles[0],
            enabled: false,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: { kind: "agentTurn", message: chatEditOriginalPrompt },
            delivery: { mode: "none" },
            state: {},
          });
          await saveCronStore(instance.state.statePath("cron", "jobs.json"), { version: 1, jobs });
        } finally {
          closeOpenClawStateDatabaseForTest();
        }
      });
      const config = JSON.parse(await readFile(instance.configPath, "utf8"));
      delete config.gateway.auth.token;
      config.gateway.controlUi.allowedOrigins = urls.map((url) => new URL(url).origin);
      await instance.state.writeConfig(config);
      await instance.startGateway();
      return { baseUrl: urls[0]!, close };
    } catch (error) {
      return runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

async function rpc<T>(page: Page, method: string, params: unknown): Promise<T> {
  return evaluateControlUiContext(
    page,
    (app, request) => {
      const client = app.gateway.snapshot.client;
      if (!client) {
        throw new Error("Gateway is disconnected");
      }
      return client.request<T>(request.method, request.params);
    },
    { method, params },
  );
}

suite.define(() => {
  it("edits an assigned automation from another person’s chat with a normal send invitation", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const admin = await context.newPage();
    await admin.goto(new URL("automations?job=" + chatEditJobId, urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    await admin.locator('[data-test-id="cron-edit"]').click();
    await admin.locator('[data-test-id="cron-advanced"]').click();
    const ownerPicker = admin.locator("openclaw-select-picker:has(#cron-owner-profile-id)");
    await selectPickerValue(ownerPicker, profiles[1]!);
    const artifacts =
      process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
        ? createControlUiE2eArtifactDir("automation-chat-owner")
        : undefined;
    if (artifacts) {
      await ownerPicker.scrollIntoViewIfNeeded();
      await admin.screenshot({
        path: path.join(artifacts, "owner-editor.png"),
        animations: "disabled",
      });
    }
    await admin.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(
        async () => (await rpc<CronJob>(admin, "cron.get", { id: chatEditJobId })).ownerProfileId,
      )
      .toBe(profiles[1]);

    const memberContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await memberContext.newPage();
    const editorKey = "agent:main:member-automation-editor";
    await member.goto(new URL("automations", urls[1]).toString());
    await waitForControlUiGatewayReady(member);
    await rpc(admin, "sessions.create", { key: editorKey, agentId: "main" });
    await rpc(admin, "session.members.add", {
      sessionKey: editorKey,
      identityId: profiles[1],
      access: "send",
    });
    await member.goto(controlUiSessionUrl(urls[1]!, editorKey));
    await waitForControlUiGatewayReady(member);
    const pane = member.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
    await pane.getByRole("textbox", { name: "Chat composer", exact: true }).fill(chatEditRequest);
    await pane.getByRole("button", { name: "Send message", exact: true }).click();
    await pane.locator(".chat-bubble").getByText(chatEditFinished).waitFor({ timeout: 30_000 });
    if (artifacts) {
      await member.screenshot({
        path: path.join(artifacts, "chat-edit.png"),
        animations: "disabled",
      });
    }
    expect(
      await rpc<CronJob>(admin, "cron.get", { id: chatEditJobId }),
      chatEditToolResult,
    ).toMatchObject({
      id: chatEditJobId,
      enabled: false,
      ownerProfileId: profiles[1],
      payload: { message: chatEditPrompt },
    });
  }, 90_000);

  it("creates a prompt-only automation with its utility model title", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    await page.goto(new URL("automations?new", urls[0]).toString());
    await waitForControlUiGatewayReady(page);
    await page.locator("#cron-payload-text").fill(namingPrompt);
    expect(await page.locator("#cron-name").count()).toBe(0);
    await page.locator('[data-test-id="cron-submit"]').click();
    await page.getByText(namingTitle, { exact: true }).first().waitFor();
    const { jobs } = await rpc<{ jobs: CronJob[] }>(page, "cron.list", { includeDisabled: true });
    const created = jobs.filter((job) => job.name === namingTitle);
    expect(created).toHaveLength(1);
    await page.goto(new URL(`automations?job=${created[0]!.id}`, urls[0]).toString());
    await page.locator('[data-test-id="cron-edit"]').click();
    await page.locator("#cron-name").fill("");
    expect(await page.locator("#cron-name").getAttribute("placeholder")).toBe(namingTitle);
    await page.locator('[data-test-id="cron-submit"]').click();
    await page.locator('[data-test-id="cron-edit"]').waitFor();
    expect((await rpc<CronJob>(page, "cron.get", { id: created[0]!.id })).name).toBe(namingTitle);
    const menu = page.locator(".cron-detail-actions .cron-job-menu");
    await menu.locator(".cron-job-menu__trigger").click();
    await menu.locator('[data-value="clone"]').click();
    const name = page.locator("#cron-name");
    expect(await name.inputValue()).toBe(`${namingTitle} copy`);
    await name.fill("Second garden");
    await page.locator('[data-test-id="cron-submit"]').click();
    await page.getByText("Second garden", { exact: true }).first().waitFor();
    const copies = await rpc<{ jobs: CronJob[] }>(page, "cron.list", { includeDisabled: true });
    expect(copies.jobs.filter((job) => job.name === "Second garden")).toHaveLength(1);
    expect(namingModels).toEqual(["edited"]);
  });

  it("fires the original due occurrence with the receiving owner’s account", async () => {
    const c = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const owner = await c.newPage();
    const recipient = await c.newPage();
    await owner.goto(new URL("automations", urls[0]).toString());
    await waitForControlUiGatewayReady(owner);
    await recipient.goto(new URL("automations", urls[2]).toString());
    await waitForControlUiGatewayReady(recipient);
    const due = Date.now() + 35_000;
    const created = await rpc<CronJob>(owner, "cron.add", {
      name: "Hand over the garden watch",
      agentId: "main",
      enabled: true,
      schedule: { kind: "at", at: new Date(due).toISOString() },
      deleteAfterRun: false,
      sessionTarget: "isolated",
      wakeMode: "now",
      delivery: { mode: "none" },
      payload: {
        kind: "agentTurn",
        message: handoffPrompt,
        model: "handoff/echo@" + handoffAccounts[0],
        toolsAllow: [],
      },
    });
    const before = await rpc<CronJob>(owner, "cron.get", { id: created.id });
    const offered = await rpc<CronJob>(owner, "cron.update", {
      id: created.id,
      expectedConfigRevision: before.configRevision,
      patch: { ownerProfileId: profiles[2] },
    });
    expect(offered).toMatchObject({
      id: created.id,
      ownerProfileId: profiles[0],
      pendingOwnerProfileId: profiles[2],
      enabled: true,
    });
    expect(offered.state.nextRunAtMs).toBe(before.state.nextRunAtMs);
    expect(before.state.nextRunAtMs).toBe(due);
    await recipient.goto(new URL("automations?job=" + created.id, urls[2]).toString());
    await waitForControlUiGatewayReady(recipient);
    const accept = recipient.locator('[data-test-id="cron-accept-transfer"]');
    await accept.waitFor();
    if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
      const dir = createControlUiE2eArtifactDir("cron-transfer-handoff");
      await recipient
        .locator(".cron-detail-header")
        .screenshot({ path: path.join(dir, "awaiting-recipient.png"), animations: "disabled" });
    }
    await accept.click();
    await expect
      .poll(async () => (await rpc<CronJob>(owner, "cron.get", { id: created.id })).ownerProfileId)
      .toBe(profiles[2]);
    const saved = await rpc<CronJob>(owner, "cron.get", { id: created.id });
    expect(saved).toMatchObject({
      id: created.id,
      enabled: true,
      schedule: created.schedule,
      payload: { kind: "agentTurn", model: "handoff/echo" },
    });
    expect(saved.pendingOwnerProfileId).toBeUndefined();
    expect(saved.state.nextRunAtMs).toBe(due);
    // No cron.run, forced tick, or post-transfer enable. Read actual run history after the due slot.
    await expect
      .poll(
        async () => {
          const j = await rpc<CronJob>(recipient, "cron.get", { id: created.id });
          return {
            status: j.state.lastRunStatus,
            error: j.state.lastError,
            accounts: [...handoffRequests],
          };
        },
        { timeout: 65_000 },
      )
      .toMatchObject({ status: "ok", accounts: ["Bob Recipient"] });
  }, 100_000);

  it("saves and transfers an owned automation, then denies the former owner", async () => {
    const pages: Page[] = [];
    for (let index = 0; index < people.length; index++) {
      const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
      const page = await context.newPage();
      await page.goto(new URL("automations", urls[index]).toString());
      await waitForControlUiGatewayReady(page);
      const identity = await evaluateControlUiContext(
        page,
        (app) => app.gateway.snapshot.selfUser?.id,
      );
      expect(identity).toBe(profiles[index]);
      pages.push(page);
    }
    const [admin, alice, bob] = pages as [Page, Page, Page];
    const job = await rpc<CronJob>(admin, "cron.add", {
      name: "Hourly session ping",
      agentId: "main",
      enabled: false,
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Send the hourly test ping." },
      delivery: { mode: "none" },
    });
    // A successful pre-transfer run proves the provider and credential path are live.
    expect(
      await rpc(admin, "cron.run", { id: job.id, mode: "force", waitTimeoutMs: 30_000 }),
    ).toMatchObject({ run: { status: "ok" } });
    expect(providerAuthorizations).toEqual(Array(2).fill("Bearer synthetic-owner-test"));
    expect(
      await readFile(path.join(instance.state.workspaceDir, "before-transfer.txt"), "utf8"),
    ).toBe("Authorized before transfer.");
    // Hold a real provider response while an already-paused job is force-running.
    // Transfer must retire that admitted occurrence before its next tool or model I/O.
    const activeRun = rpc(admin, "cron.run", { id: job.id, mode: "force", waitTimeoutMs: 30_000 });
    await expect.poll(() => heldProviderResponse !== undefined).toBe(true);
    await rpc(admin, "cron.update", { id: job.id, patch: { ownerProfileId: profiles[1] } });
    writeToolCall(heldProviderResponse!, "write", {
      path: path.join(instance.state.workspaceDir, "after-transfer.txt"),
      content: "Must not be written after transfer.",
    });
    expect(await activeRun).toMatchObject({
      run: { status: "error", error: expect.stringContaining("ownership transferred") },
    });
    await expect(
      readFile(path.join(instance.state.workspaceDir, "after-transfer.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(providerAuthorizations).toEqual(Array(3).fill("Bearer synthetic-owner-test"));
    for (const [index, page] of pages.entries()) {
      await page.goto(new URL("automations?job=" + job.id, urls[index]).toString());
      await waitForControlUiGatewayReady(page);
      await page.locator('[data-test-id="cron-edit"]').click();
      await page.locator("#cron-payload-text").waitFor();
    }
    expect(await alice.locator("#cron-name").isDisabled()).toBe(false);
    expect(await bob.locator("#cron-name").count()).toBe(0);
    expect(await bob.locator("#cron-payload-text").isDisabled()).toBe(true);
    expect(await admin.locator("#cron-owner-profile-id").isDisabled()).toBe(false);
    const ownerPicker = alice.locator("openclaw-select-picker:has(#cron-owner-profile-id)");
    expect(await ownerPicker.textContent()).toContain("Alice Owner");
    if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
      await alice.locator('[data-test-id="cron-advanced"]').click();
      const artifacts = createControlUiE2eArtifactDir("automation-owner-after");
      const frame = await takeControlUiScreenshotFrame(alice, ownerPicker, [ownerPicker], {
        viewport: { width: 1440, height: 1000 },
        scrollTo: ownerPicker,
        animations: "disabled",
      });
      await writeFile(path.join(artifacts, "owner-editor.png"), frame.png);
      await alice.locator('[data-test-id="cron-advanced"]').click();
    }
    await alice.locator("#cron-name").fill("Hourly ping edited by Alice");
    await alice.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).name)
      .toBe("Hourly ping edited by Alice");
    await alice.locator('[data-test-id="cron-edit"]').click();
    await alice.locator('[data-test-id="cron-advanced"]').click();
    await selectPickerValue(ownerPicker, profiles[2]!);
    await alice.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).ownerProfileId)
      .toBe(profiles[2]);
    const transferred = await rpc<CronJob>(admin, "cron.get", { id: job.id });
    expect(transferred.enabled).toBe(false);
    await alice.locator('[data-test-id="cron-edit"]').click();
    await expect.poll(() => alice.locator("#cron-payload-text").isDisabled()).toBe(true);
    expect(await alice.locator("#cron-name").count()).toBe(0);
    await expect(
      rpc(alice, "cron.update", { id: job.id, patch: { name: "Former owner cannot edit" } }),
    ).rejects.toThrow();
    await bob.reload();
    await waitForControlUiGatewayReady(bob);
    await expect.poll(() => bob.locator("#cron-name").isDisabled()).toBe(false);
    await bob.locator("#cron-name").fill("Hourly ping edited by Bob");
    await bob.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).name)
      .toBe("Hourly ping edited by Bob");
    await expect(rpc(alice, "cron.run", { id: job.id, mode: "force" })).rejects.toThrow();
    const sharedSession = "agent:main:owner-transfer-provider-proof";
    await rpc(bob, "sessions.create", { key: sharedSession, agentId: "main" });
    for (const sessionTarget of ["isolated", `session:${sharedSession}`]) {
      await rpc(bob, "cron.update", { id: job.id, patch: { sessionTarget } });
      expect(
        await rpc(bob, "cron.run", { id: job.id, mode: "force", waitTimeoutMs: 30_000 }),
      ).toMatchObject({
        run: { status: "error", error: expect.stringContaining("fresh execution authority") },
      });
      // Check only after the run settles: an enqueue acknowledgment cannot prove no I/O.
      expect(providerAuthorizations).toEqual(Array(3).fill("Bearer synthetic-owner-test"));
    }

    const boundWorkspace = path.join(instance.state.workspaceDir, "legacy-bound");
    await mkdir(boundWorkspace);
    await rpc(admin, "sessions.create", {
      key: legacyRunKey,
      agentId: "main",
      cwd: boundWorkspace,
    });
    const executeLegacy = async (id: string, witness: string) => {
      legacyOperation = "run";
      legacyCalls = 0;
      legacyModels.length = 0;
      legacyWitness = witness;
      expect(
        await rpc(admin, "cron.run", { id, mode: "force", waitTimeoutMs: 30_000 }),
      ).toMatchObject({ run: { status: "ok" } });
      expect(await readFile(path.join(boundWorkspace, "executed.txt"), "utf8")).toBe(witness);
      expect(legacyModels).toEqual(["edited", "edited"]);
    };
    // The same administrator edits a fresh legacy job through the actual page.
    await admin.goto(new URL("automations?job=legacy-ui-edit", urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    await admin.locator('[data-test-id="cron-edit"]').click();
    await admin.locator("#cron-name").waitFor();
    await selectChatModel(admin.locator(".cron-prompt__run-controls"), "fixture/edited");
    await admin.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: "legacy-ui-edit" })).payload)
      .toMatchObject({ model: "fixture/edited", toolsAllow: ["write"] });
    await executeLegacy("legacy-ui-edit", "UI-edited legacy job executed.");

    const editorKey = "agent:main:legacy-admin-editor";
    await rpc(admin, "sessions.create", { key: editorKey, agentId: "main" });
    await admin.goto(controlUiSessionUrl(urls[0]!, editorKey));
    await waitForControlUiGatewayReady(admin);
    const pane = admin.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
    for (const operation of ["model", "cap"] as const) {
      legacyOperation = operation;
      legacyCalls = 0;
      await pane
        .getByRole("textbox", { name: "Chat composer", exact: true })
        .fill(
          operation === "model"
            ? "Change only the legacy automation model and fallback."
            : "Resave the legacy automation prompt and existing tool cap.",
        );
      await pane.getByRole("button", { name: "Send message", exact: true }).click();
      await pane
        .locator(".chat-bubble")
        .getByText("Legacy automation " + operation + " completed.", { exact: true })
        .waitFor({ timeout: 30_000 });
      expect(
        (await rpc<CronJob>(admin, "cron.get", { id: "legacy-agent-edit" })).payload,
      ).toMatchObject({
        model: "fixture/edited",
        fallbacks: ["fixture/echo"],
        message:
          operation === "model"
            ? "Write the execution witness."
            : "Write the execution witness after the prompt edit.",
        toolsAllow: ["write"],
      });
      await executeLegacy(
        "legacy-agent-edit",
        "Agent-edited legacy job executed after " + operation + ".",
      );
    }
    // Read the private execution envelope only after this disposable Gateway
    // stops; public cron.get intentionally omits these authority fields.
    await instance.stopGateway();
    await withEnvAsync(instance.state.envVars, async () => {
      try {
        const stored = await loadCronStore(instance.state.statePath("cron", "jobs.json"));
        for (const id of ["legacy-ui-edit", "legacy-agent-edit"]) {
          const saved = stored.jobs.find((entry) => entry.id === id)!;
          expect(saved).toBeDefined();
          expect(saved.owner).toBeUndefined();
          expect(saved.ownerProfileId).toBe(profiles[0]);
          expect(saved.sessionTarget).toBe("session:" + legacyRunKey);
          expect(saved.scheduledToolPolicy).toEqual({ version: 1, mode: "trusted" });
          expect(saved.toolsAllowProvenance).toBeUndefined();
          expect(saved.operatorSource).toBeUndefined();
        }
      } finally {
        closeOpenClawStateDatabaseForTest();
      }
    });
  }, 120_000);
});
