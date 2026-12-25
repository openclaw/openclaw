import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Locator, Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import { summarizeMockInferenceRequest } from "../../../scripts/e2e/lib/mock-inference-facts.ts";
import { resolveCronOperatorExecutionRevision } from "../../../src/cron/service/jobs-tool-policy.ts";
import {
  loadCronJobsStoreWithConfigJobsReadOnly,
  loadCronStore,
  saveCronStore,
} from "../../../src/cron/store.ts";
import type { CronStoredJob } from "../../../src/cron/types.ts";
import { writeToolCall } from "../../../src/gateway/gateway-provider-fixture.test-support.ts";
import { operatorRecoverySnapshotFixture } from "../../../src/gateway/server/client-fixtures.test-support.ts";
import { closeOpenClawStateDatabaseForTest } from "../../../src/state/openclaw-state-db.ts";
import { connectUserModelAccount } from "../../../src/state/user-model-accounts.ts";
import {
  mergeProfiles,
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
import {
  takeControlUiScreenshotFrame,
  waitForControlUiFrameLayout,
  waitForControlUiProofSurface,
} from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { selectChatModel, selectPickerValue } from "../test-helpers/select-picker-e2e.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";
import { createGatewayProxy, gatewayProxyRoute } from "./gateway-proxy.test-support.ts";

const people = [
  { name: "Administrator", email: "admin@example.test", role: "administrator" },
  { name: "Alice Owner", email: "alice@example.test", role: "member" },
  { name: "Bob Recipient", email: "bob@example.test", role: "member" },
  { name: "Morgan", email: "morgan@example.test", role: "administrator" },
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
const memberRecoveryJobId = "member-account-recovery";
const restrictedRecoveryJobId = "restricted-account-recovery";
const restrictedPendingJobId = "restricted-owner-authorization";
const endedMemberSignInJobId = "ended-member-sign-in";
const mergedOwnerJobId = "merged-owner-first-sign-in";
const mergedRecipientJobId = "merged-recipient-pending-host";
const liveOnlyHostJobId = "live-only-pending-host";
const chatEditRequest = "Change the morning garden reminder to check the soil first.";
const chatEditPrompt = "Check the soil before watering.";
const chatEditOriginalPrompt = "Check the water level in the garden.";
const chatEditFinished = "Finished checking the garden reminder.";
let chatEditToolResult: string | undefined;
const firstSignInJobId = "chat-linked-first-sign-in";
const firstSignInParent = "agent:main:garden-first-sign-in";
const firstSignInRequest = "Save the revised garden instructions using my current sign-in.";
const firstSignInPrompt = "Review the water level before opening the greenhouse.";
const firstSignInFinished = "Finished trying to save the garden instructions.";
let firstSignInToolResult: string | undefined;
const independentSignInJobId = "independent-first-sign-in";
const independentSignInRequest = "Enable my independent garden reminder from this chat.";
const independentSignInFinished = "Finished trying to enable the independent garden reminder.";
const suite = createControlUiE2eSuite({
  name: "Human automation ownership through the real Gateway",
  startServerBeforeBrowser: true,
  trackBrowserContexts: true,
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
            const firstSignIn = JSON.stringify(body.input)?.includes(firstSignInRequest);
            if (firstSignIn || JSON.stringify(body.input)?.includes(independentSignInRequest)) {
              const result = body.input?.findLast((item) => item.type === "function_call_output");
              if (!result) {
                writeToolCall(response, "automations", {
                  action: "update",
                  jobId: firstSignIn ? firstSignInJobId : independentSignInJobId,
                  job: firstSignIn
                    ? { payload: { kind: "agentTurn", message: firstSignInPrompt } }
                    : { enabled: true },
                });
              } else {
                firstSignInToolResult = result.output;
                writeOpenAiResponsesText(response, {
                  text: firstSignIn ? firstSignInFinished : independentSignInFinished,
                  messageId: "first-sign-in-message",
                  responseId: "first-sign-in-response",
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
          OPENCLAW_SKIP_CRON: "0",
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
                  agents: ["main"],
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
            entries: {
              main: { identity: { name: "Automation Test" } },
              restricted: { identity: { name: "Restricted account target" } },
            },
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
          const firstSignInJob: CronStoredJob = {
            id: firstSignInJobId,
            name: "Greenhouse reminder",
            agentId: "main",
            ownerProfileId: profiles[1],
            owner: { agentId: "main", sessionKey: firstSignInParent, accountId: "default" },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: firstSignInParent,
              ownerAccountId: "default",
            },
            enabled: false,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "Review the greenhouse.", toolsAllow: [] },
            delivery: { mode: "none" },
            state: {},
          };
          jobs.push(firstSignInJob, {
            ...firstSignInJob,
            id: independentSignInJobId,
            ownerProfileId: profiles[0],
            name: "Independent garden reminder",
            owner: undefined,
            scheduledToolPolicy: { version: 1, mode: "trusted" },
          });
          const memberRecovery: CronStoredJob = {
            id: memberRecoveryJobId,
            name: "Member garden reminder",
            agentId: "main",
            ownerProfileId: profiles[1],
            enabled: false,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              message: handoffPrompt,
              model: "handoff/echo@" + handoffAccounts[0],
              toolsAllow: [],
            },
            delivery: { mode: "none" },
            state: {},
          };
          memberRecovery.operatorSource = {
            source: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "member-recovery-fixture",
              snapshot: operatorRecoverySnapshotFixture(profiles[0]!, "member-recovery-fixture", {
                scopes: ["operator.admin"],
              }),
            },
            executionRevision: resolveCronOperatorExecutionRevision(memberRecovery),
          };
          jobs.push(memberRecovery);
          const restrictedRecovery: CronStoredJob = {
            ...memberRecovery,
            id: restrictedRecoveryJobId,
            name: "Restricted account recovery",
            agentId: "restricted",
          };
          restrictedRecovery.operatorSource = {
            source: { ...memberRecovery.operatorSource.source, agentId: "restricted" },
            executionRevision: resolveCronOperatorExecutionRevision(restrictedRecovery),
          };
          jobs.push(restrictedRecovery, {
            ...restrictedRecovery,
            id: restrictedPendingJobId,
            name: "Restricted paused authorization",
            operatorSource: undefined,
            ownerTransferPending: true,
          });
          const endedMemberSignIn: CronStoredJob = {
            ...memberRecovery,
            id: endedMemberSignInJobId,
            name: "Reminder with an ended sign-in",
            payload: {
              kind: "agentTurn",
              message: handoffPrompt,
              model: "handoff/echo",
              toolsAllow: [],
            },
          };
          endedMemberSignIn.operatorSource = {
            source: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "ended-member-sign-in",
              snapshot: operatorRecoverySnapshotFixture(profiles[1]!, "ended-member-sign-in", {
                scopes: ["operator.read", "operator.write"],
                device: { deviceId: "removed-member-device", key: "a".repeat(64) },
              }),
            },
            executionRevision: resolveCronOperatorExecutionRevision(endedMemberSignIn),
          };
          jobs.push(endedMemberSignIn);
          const former = ensureProfileForEmail("former-alice@example.test", { env: instance.env });
          mergeProfiles(former.id, profiles[1]!, { env: instance.env });
          jobs.push({
            ...memberRecovery,
            id: mergedOwnerJobId,
            name: "Reminder from an earlier profile",
            ownerProfileId: former.id,
            operatorSource: undefined,
            payload: {
              kind: "agentTurn",
              message: handoffPrompt,
              model: "handoff/echo@" + handoffAccounts[1],
              toolsAllow: [],
            },
          });
          const formerAdmin = ensureProfileForEmail("former-admin@example.test", {
            env: instance.env,
          });
          mergeProfiles(formerAdmin.id, profiles[0]!, { env: instance.env });
          jobs.push({
            ...memberRecovery,
            id: mergedRecipientJobId,
            name: "Host command awaiting authorization",
            ownerProfileId: formerAdmin.id,
            operatorSource: undefined,
            ownerTransferPending: true,
            payload: { kind: "command", argv: [process.execPath, "--version"] },
          });
          jobs.push({
            ...memberRecovery,
            id: liveOnlyHostJobId,
            name: "Workshop reminder awaiting authorization",
            ownerProfileId: profiles[3],
            operatorSource: undefined,
            ownerTransferPending: true,
            payload: { kind: "command", argv: [process.execPath, "--version"] },
          });
          await saveCronStore(instance.state.statePath("cron", "jobs.json"), { version: 1, jobs });
        } finally {
          closeOpenClawStateDatabaseForTest();
        }
      });
      const config = JSON.parse(await readFile(instance.configPath, "utf8"));
      delete config.gateway.auth.token;
      config.gateway.controlUi.allowedOrigins = urls.map((url) => new URL(url).origin);
      const pluginId = "live-only-automation-access";
      const pluginDir = instance.state.statePath("plugins", pluginId);
      await mkdir(pluginDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: pluginId,
          version: "1.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          activation: { onStartup: true },
          configSchema: { type: "object", properties: {} },
        }),
      );
      await writeFile(
        path.join(pluginDir, "index.cjs"),
        [
          "module.exports = { id: 'live-only-automation-access', name: 'Live-only automation access', register(api) {",
          "const signal = new AbortController().signal;",
          "api.registerGatewayAccessPolicy({ authorize({ profile }) {",
          "if (!profile.emails.includes('morgan@example.test')) return undefined;",
          "return { signal, assertCurrent() { signal.throwIfAborted(); } };",
          "} }); } };",
        ].join("\n"),
      );
      config.plugins = {
        allow: [pluginId],
        load: { paths: [pluginDir] },
        entries: { [pluginId]: { enabled: true } },
      };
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

async function captureAccountProof(page: Page, target: Locator, name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
    return;
  }
  await target.evaluate((element) =>
    element.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }),
  );
  await waitForControlUiProofSurface(target, [target]);
  await waitForControlUiFrameLayout([target]);
  const bounds = await target.boundingBox();
  expect(bounds).not.toBeNull();
  const frame = await page.screenshot({ animations: "disabled", caret: "hide", scale: "device" });
  expect(await target.boundingBox()).toEqual(bounds);
  const artifacts = createControlUiE2eArtifactDir("automation-" + name);
  await writeFile(path.join(artifacts, name + ".png"), frame);
  await writeFile(path.join(artifacts, name + ".bounds.json"), JSON.stringify(bounds));
}

suite.define(() => {
  it("saves a linked automation's first sign-in from its original chat and enables an independent job from any chat", async () => {
    const send = async (
      page: Page,
      person: number,
      key: string,
      message: string,
      finished: string,
    ) => {
      await page.goto(controlUiSessionUrl(urls[person]!, key));
      await waitForControlUiGatewayReady(page);
      const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
      await pane.getByRole("textbox", { name: "Chat composer", exact: true }).fill(message);
      await pane.getByRole("button", { name: "Send message", exact: true }).click();
      await pane
        .locator(".chat-bubble")
        .getByText(finished, { exact: true })
        .waitFor({ timeout: 30_000 });
    };
    const memberContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await memberContext.newPage();
    await member.goto(new URL("automations", urls[1]).toString());
    await waitForControlUiGatewayReady(member);
    const other = "agent:main:garden-other-sign-in";
    const parent = await rpc<{ key: string; sessionId: string }>(member, "sessions.create", {
      key: firstSignInParent,
      agentId: "main",
    });
    await rpc(member, "sessions.create", { key: other, agentId: "main" });
    const before = await rpc<CronJob>(member, "cron.get", { id: firstSignInJobId });
    const readStoredJobs = async () =>
      (
        await loadCronJobsStoreWithConfigJobsReadOnly(
          instance.state.statePath("cron", "jobs.json"),
          instance.state.env,
        )
      ).store.jobs;
    await send(member, 1, other, firstSignInRequest, firstSignInFinished);
    expect(firstSignInToolResult).toContain("original requester");
    expect(await rpc<CronJob>(member, "cron.get", { id: firstSignInJobId })).toEqual(before);
    expect(
      (await readStoredJobs()).find((job) => job.id === firstSignInJobId)?.operatorSource,
    ).toBeUndefined();
    await send(member, 1, firstSignInParent, firstSignInRequest, firstSignInFinished);
    expect(
      await rpc<CronJob>(member, "cron.get", { id: firstSignInJobId }),
      firstSignInToolResult,
    ).toMatchObject({
      enabled: false,
      payload: { message: firstSignInPrompt },
    });
    const adminContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const admin = await adminContext.newPage();
    await admin.goto(new URL("automations", urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    const adminKey = "agent:main:garden-independent-sign-in";
    await rpc(admin, "sessions.create", { key: adminKey, agentId: "main" });
    await send(admin, 0, adminKey, independentSignInRequest, independentSignInFinished);
    expect(
      await rpc<CronJob>(admin, "cron.get", { id: independentSignInJobId }),
      firstSignInToolResult,
    ).toMatchObject({
      enabled: true,
    });
    const stored = await readStoredJobs();
    expect(stored.find((job) => job.id === firstSignInJobId)).toMatchObject({
      sourceConversation: { sessionKey: parent.key, sessionId: parent.sessionId },
      operatorSource: { source: { snapshot: { profileId: profiles[1] } } },
    });
    expect(stored.find((job) => job.id === independentSignInJobId)).toMatchObject({
      operatorSource: { source: { kind: "gateway", snapshot: { profileId: profiles[0] } } },
    });
    await suite.closeBrowserContext(memberContext);
    await suite.closeBrowserContext(adminContext);
  }, 120_000);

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

  it("saves another owner’s automation using the administrator’s account", async () => {
    const c = await suite.newBrowserContext({
      ...createControlUiE2eContextOptions(),
      viewport: { width: 1440, height: 1000 },
    });
    const admin = await c.newPage();
    const alice = await c.newPage();
    await admin.goto(new URL("automations", urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    await alice.goto(new URL("automations", urls[1]).toString());
    await waitForControlUiGatewayReady(alice);
    const created = await rpc<CronJob>(admin, "cron.add", {
      name: "Administrator garden handoff",
      agentId: "main",
      enabled: true,
      schedule: { kind: "every", everyMs: 3_600_000 },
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
    await rpc(admin, "cron.update", {
      id: created.id,
      expectedConfigRevision: created.configRevision,
      patch: { ownerProfileId: profiles[1] },
    });
    const transferred = await rpc<CronJob>(alice, "cron.get", { id: created.id });
    await rpc(alice, "cron.update", {
      id: created.id,
      expectedConfigRevision: transferred.configRevision,
      patch: { ownerProfileId: profiles[1] },
    });
    await rpc(alice, "cron.update", { id: created.id, patch: { enabled: false } });
    const before = await rpc<CronJob>(admin, "cron.get", { id: created.id });
    const requestsBefore = handoffRequests.length;
    await admin.goto(
      new URL("automations?job=" + created.id + "&tab=settings", urls[0]).toString(),
    );
    await waitForControlUiGatewayReady(admin);
    const prompt = admin.locator("#cron-payload-text");
    await prompt.waitFor();
    const label = "Garden schedule";
    await admin.locator("#cron-name").fill(label);
    await admin.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: created.id })).displayName)
      .toBe(label);
    const renamed = await rpc<CronJob>(admin, "cron.get", { id: created.id });
    expect(renamed).toMatchObject({
      ownerProfileId: profiles[1],
      name: before.name,
      payload: before.payload,
      enabled: false,
    });
    await admin.goto(
      new URL("automations?job=" + created.id + "&tab=settings", urls[0]).toString(),
    );
    await waitForControlUiGatewayReady(admin);
    await prompt.waitFor();
    expect(await admin.locator("#cron-name").inputValue()).toBe(label);
    await prompt.fill(handoffPrompt + " Report only changes.");
    const saveUsingOwnAccount = admin.locator('[data-test-id="cron-save-own-account"]');
    expect(await saveUsingOwnAccount.textContent()).toContain("Save using my account");
    expect(await admin.locator(".cron-account-save").textContent()).toContain(
      "You’ll own this automation.",
    );
    expect(await admin.locator(".cron-account-save").textContent()).toContain(
      "Use Run now for an immediate run.",
    );
    await captureAccountProof(admin, admin.locator(".cron-account-save"), "account-action");
    await admin.locator('[data-test-id="cron-submit"]').click();
    const refusal = admin.getByRole("alert").filter({ hasText: "original requester" });
    await refusal.waitFor({ state: "visible" });
    expect(await refusal.textContent()).toContain("Save using my account");
    expect(await refusal.textContent()).not.toContain("invalid cron.update params");
    expect(await prompt.inputValue()).toBe(handoffPrompt + " Report only changes.");
    expect((await rpc<CronJob>(admin, "cron.get", { id: created.id })).payload).toEqual(
      before.payload,
    );
    await captureAccountProof(admin, refusal, "requester-refusal");
    await saveUsingOwnAccount.click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: created.id })).ownerProfileId)
      .toBe(profiles[0]);
    const saved = await rpc<CronJob>(admin, "cron.get", { id: created.id });
    expect(saved).toMatchObject({
      id: created.id,
      enabled: false,
      schedule: before.schedule,
      payload: {
        kind: "agentTurn",
        model: "handoff/echo",
        message: handoffPrompt + " Report only changes.",
      },
    });
    expect(handoffRequests).toHaveLength(requestsBefore);
    expect(saved.canUseOwnAccount).toBe(false);
    await admin.goto(
      new URL("automations?job=" + created.id + "&tab=settings", urls[0]).toString(),
    );
    await waitForControlUiGatewayReady(admin);
    await prompt.waitFor();
    await expect.poll(() => saveUsingOwnAccount.count()).toBe(0);
    await captureAccountProof(
      admin,
      admin.locator('[data-test-id="cron-advanced"]'),
      "current-account",
    );
    await admin.locator('[data-test-id="cron-cancel"]').click();
    const runNow = admin.locator('[data-test-id="cron-run-now"]');
    await runNow.waitFor();
    expect(await runNow.textContent()).toContain("Run now");
    await runNow.click();
    await expect.poll(() => handoffRequests.slice(requestsBefore)).toEqual(["Administrator"]);
  });

  it("lets a member recover their own automation from another account", async () => {
    const c = await suite.newBrowserContext({
      ...createControlUiE2eContextOptions(),
      viewport: { width: 1440, height: 1000 },
    });
    const member = await c.newPage();
    await member.goto(
      new URL("automations?job=" + memberRecoveryJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    const prompt = member.locator("#cron-payload-text");
    await prompt.waitFor();
    const before = await rpc<CronJob>(member, "cron.get", { id: memberRecoveryJobId });
    const model = member.locator("[data-chat-model-select]");
    await expect.poll(() => model.textContent()).toContain("handoff/echo · Saved personal account");
    const modelBounds = await model.boundingBox();
    for (const control of [
      member.locator('[data-test-id="cron-schedule-frequency"]'),
      member.locator(".cron-editor-schedule .cron-tray-pair"),
    ]) {
      const schedule = await control.boundingBox();
      expect(
        schedule &&
          modelBounds &&
          (schedule.y + schedule.height <= modelBounds.y ||
            modelBounds.y + modelBounds.height <= schedule.y ||
            schedule.x + schedule.width <= modelBounds.x),
      ).toBe(true);
    }
    const requestsBefore = handoffRequests.length;
    const revised = handoffPrompt + " Report the member’s findings.";
    await prompt.fill(revised);
    const account = member.locator('[data-test-id="cron-save-own-account"]');
    await account.waitFor();
    const help = member.locator(".cron-account-save");
    expect(await help.textContent()).toContain("Future runs use your account and permissions.");
    expect(await help.textContent()).not.toContain("You’ll own this automation.");
    await member.locator('[data-test-id="cron-submit"]').click();
    const refusal = member.getByRole("alert").filter({ hasText: "original requester" });
    await refusal.waitFor({ state: "visible" });
    expect(await refusal.textContent()).toContain("Save using my account");
    expect(await prompt.inputValue()).toBe(revised);
    expect((await rpc<CronJob>(member, "cron.get", { id: memberRecoveryJobId })).payload).toEqual(
      before.payload,
    );
    await captureAccountProof(member, help, "member-recovery");
    await account.click();
    await expect
      .poll(
        async () => (await rpc<CronJob>(member, "cron.get", { id: memberRecoveryJobId })).payload,
      )
      .toMatchObject({ message: revised, model: "handoff/echo" });
    const saved = await rpc<CronJob>(member, "cron.get", { id: memberRecoveryJobId });
    expect(saved).toMatchObject({
      ownerProfileId: profiles[1],
      enabled: false,
      schedule: before.schedule,
      canUseOwnAccount: false,
    });
    expect(handoffRequests).toHaveLength(requestsBefore);
    await member.goto(
      new URL("automations?job=" + memberRecoveryJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    await prompt.waitFor();
    await expect.poll(() => account.count()).toBe(0);
    await member.locator('[data-test-id="cron-cancel"]').click();
    const runNow = member.locator('[data-test-id="cron-run-now"]');
    await runNow.waitFor();
    await runNow.click();
    await expect.poll(() => handoffRequests.slice(requestsBefore)).toEqual(["Alice Owner"]);
  });

  it("offers the member recovery action for their own ended sign-in", async () => {
    const c = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await c.newPage();
    await member.goto(
      new URL("automations?job=" + endedMemberSignInJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    const account = member.locator('[data-test-id="cron-save-own-account"]');
    await account.waitFor();
    const before = await rpc<CronJob>(member, "cron.get", { id: endedMemberSignInJobId });
    expect(before).toMatchObject({
      ownerProfileId: profiles[1],
      enabled: false,
      canUseOwnAccount: true,
    });
    const requestsBefore = handoffRequests.length;
    await account.click();
    await expect
      .poll(
        async () =>
          (await rpc<CronJob>(member, "cron.get", { id: endedMemberSignInJobId })).canUseOwnAccount,
      )
      .toBe(false);
    const saved = await rpc<CronJob>(member, "cron.get", { id: endedMemberSignInJobId });
    expect(saved).toMatchObject({
      ownerProfileId: profiles[1],
      enabled: false,
      schedule: before.schedule,
      payload: before.payload,
    });
    expect(handoffRequests).toHaveLength(requestsBefore);
  });

  it("offers account recovery after choosing an accessible target and checks paused authorization against the saved target", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await context.newPage();
    await member.goto(
      new URL("automations?job=" + restrictedRecoveryJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    await member.locator("#cron-payload-text").waitFor();
    const recovery = await rpc<CronJob>(member, "cron.get", { id: restrictedRecoveryJobId });
    expect(recovery).toMatchObject({ canManage: true, canUseOwnAccount: false });
    const account = member.locator('[data-test-id="cron-save-own-account"]');
    expect(await account.count()).toBe(0);
    await expect(
      rpc(member, "cron.update", {
        id: restrictedRecoveryJobId,
        expectedConfigRevision: recovery.configRevision,
        executionAccount: "self",
        patch: {},
      }),
    ).rejects.toThrow(/agent|role/i);
    const page = await rpc<{ jobs: CronJob[] }>(member, "cron.list", {
      includeDisabled: true,
      includeDeliveryPreviews: false,
      query: "Restricted",
      limit: 1,
      sortBy: "name",
      sortDir: "asc",
    });
    expect(page.jobs).toMatchObject([{ id: restrictedRecoveryJobId, canUseOwnAccount: false }]);
    const placement = member.locator(".cron-editor-placement openclaw-agent-select");
    await placement.locator(".agent-select__trigger").click();
    await member.getByRole("option", { name: "Automation Test", exact: true }).click();
    await account.waitFor();
    const session = member.locator("#cron-session-key");
    if (!(await session.isVisible())) {
      await member.locator('[data-test-id="cron-advanced"]').click();
    }
    await session.fill("agent:restricted:private");
    await expect.poll(() => account.count()).toBe(0);
    await session.fill("");
    await account.waitFor();
    const requestsBefore = handoffRequests.length;
    await account.click();
    await expect
      .poll(
        async () =>
          (await rpc<CronJob>(member, "cron.get", { id: restrictedRecoveryJobId })).agentId,
      )
      .toBe("main");
    expect(await rpc<CronJob>(member, "cron.get", { id: restrictedRecoveryJobId })).toMatchObject({
      agentId: "main",
      ownerProfileId: profiles[1],
      enabled: false,
      canUseOwnAccount: false,
    });
    expect(handoffRequests).toHaveLength(requestsBefore);
    await member.goto(
      new URL("automations?job=" + restrictedPendingJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    await member.locator("#cron-payload-text").waitFor();
    expect(
      await rpc<CronJob>(member, "cron.get", {
        id: restrictedPendingJobId,
        accountTarget: { agentId: "main" },
      }),
    ).toMatchObject({
      canManage: true,
      pendingOwnerAuthorization: { canAuthorize: false },
    });
    expect(await member.locator('[data-test-id="cron-authorize-owner-execution"]').count()).toBe(0);
  });

  it("saves a merged owner’s first sign-in through ordinary Save changes", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await context.newPage();
    await member.goto(
      new URL("automations?job=" + mergedOwnerJobId + "&tab=settings", urls[1]).toString(),
    );
    await waitForControlUiGatewayReady(member);
    const prompt = member.locator("#cron-payload-text");
    await prompt.waitFor();
    const before = await rpc<CronJob>(member, "cron.get", { id: mergedOwnerJobId });
    expect(before.ownerProfileId).not.toBe(profiles[1]);
    const adminContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const admin = await adminContext.newPage();
    await admin.goto(new URL("automations?job=" + mergedOwnerJobId, urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    const setEnabled = (enabled: boolean) =>
      rpc<CronJob>(admin, "cron.update", { id: mergedOwnerJobId, patch: { enabled } });
    await expect(setEnabled(true)).rejects.toThrow("original requester");
    expect(await rpc<CronJob>(admin, "cron.get", { id: mergedOwnerJobId })).toMatchObject({
      enabled: false,
      ownerProfileId: before.ownerProfileId,
    });
    const requestsBefore = handoffRequests.length;
    const revised = handoffPrompt + " Include the merged owner’s update.";
    await prompt.fill(revised);
    await member.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(member, "cron.get", { id: mergedOwnerJobId })).payload)
      .toMatchObject({ message: revised });
    const saved = await rpc<CronJob>(member, "cron.get", { id: mergedOwnerJobId });
    expect(saved).toMatchObject({
      ownerProfileId: before.ownerProfileId,
      enabled: false,
      schedule: before.schedule,
    });
    expect(handoffRequests).toHaveLength(requestsBefore);
    await expect(setEnabled(true)).resolves.toMatchObject({ enabled: true });
    await expect(setEnabled(false)).resolves.toMatchObject({ enabled: false });
    const runNow = member.locator('[data-test-id="cron-run-now"]');
    await runNow.waitFor();
    await runNow.click();
    await expect.poll(() => handoffRequests.slice(requestsBefore)).toEqual(["Alice Owner"]);
  });

  it("explains and recovers a paused host command assigned to a member", async () => {
    const adminContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const admin = await adminContext.newPage();
    await admin.goto(new URL("automations", urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    const job = await rpc<CronJob>(admin, "cron.add", {
      name: "Paused host command",
      agentId: "main",
      enabled: false,
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "command", argv: ["fixture-command"] },
      delivery: { mode: "none" },
    });
    await rpc(admin, "cron.update", { id: job.id, patch: { ownerProfileId: profiles[1] } });
    const memberContext = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const member = await memberContext.newPage();
    await member.goto(new URL(`automations?job=${job.id}`, urls[1]).toString());
    await waitForControlUiGatewayReady(member);
    const notice = member.locator('[data-test-id="cron-owner-authorization-pending"]');
    await notice.waitFor();
    await captureAccountProof(member, notice, "member-host");
    expect(await notice.textContent()).toContain("Host automations require administrator access");
    expect(await member.locator('[data-test-id="cron-authorize-owner-execution"]').count()).toBe(0);
    expect(await member.locator('[data-test-id="cron-toggle-enabled"] input').isDisabled()).toBe(
      true,
    );
    await member.locator('[data-test-id="cron-edit"]').click();
    const picker = member.locator("openclaw-select-picker:has(#cron-owner-profile-id)");
    if (!(await picker.isVisible())) {
      await member.locator('[data-test-id="cron-advanced"]').click();
    }
    await selectPickerValue(picker, profiles[0]!);
    await member.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).ownerProfileId)
      .toBe(profiles[0]);
    await admin.goto(new URL(`automations?job=${job.id}`, urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    const authorize = admin.locator('[data-test-id="cron-authorize-owner-execution"]');
    await authorize.click();
    await expect
      .poll(async () => {
        const saved = await rpc<CronJob>(admin, "cron.get", { id: job.id });
        return { enabled: saved.enabled, pending: saved.pendingOwnerAuthorization };
      })
      .toEqual({ enabled: false, pending: undefined });
  });

  it("shows pending host authorization to an administrator with live-only Gateway access", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    await page.goto(new URL("automations?job=" + liveOnlyHostJobId, urls[3]).toString());
    await waitForControlUiGatewayReady(page);
    const job = await rpc<CronJob>(page, "cron.get", { id: liveOnlyHostJobId });
    expect(job.pendingOwnerAuthorization).toEqual({ canAuthorize: false });
    const notice = page.locator('[data-test-id="cron-owner-authorization-pending"]');
    await notice.waitFor();
    await captureAccountProof(page, notice, "live-only-host");
    expect(await notice.textContent()).toContain("Gateway access that supports scheduled runs");
    expect(await notice.textContent()).not.toContain(
      "Host automations require administrator access",
    );
    expect(await page.locator('[data-test-id="cron-authorize-owner-execution"]').count()).toBe(0);
    expect(await page.locator('[data-test-id="cron-toggle-enabled"] input').isDisabled()).toBe(
      true,
    );
  });

  it("authorizes and runs a paused host command after the assigned administrator’s profile merges", async () => {
    const context = await suite.newBrowserContext(createControlUiE2eContextOptions());
    const admin = await context.newPage();
    await admin.goto(new URL("automations?job=" + mergedRecipientJobId, urls[0]).toString());
    await waitForControlUiGatewayReady(admin);
    const before = await rpc<CronJob>(admin, "cron.get", { id: mergedRecipientJobId });
    expect(before.ownerProfileId).not.toBe(profiles[0]);
    expect(before.pendingOwnerAuthorization).toEqual({ canAuthorize: true });
    const authorize = admin.locator('[data-test-id="cron-authorize-owner-execution"]');
    await authorize.waitFor();
    const notice = admin.locator('[data-test-id="cron-owner-authorization-pending"]');
    expect(await notice.textContent()).toContain("The owner must authorize future runs");
    if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
      const artifacts = createControlUiE2eArtifactDir("automation-owner-after");
      const header = admin.locator(".cron-detail-header");
      const frame = await takeControlUiScreenshotFrame(admin, header, [notice, authorize], {
        viewport: { width: 1440, height: 1000 },
        scrollTo: header,
        elements: [header, notice, authorize],
        animations: "disabled",
      });
      await writeFile(path.join(artifacts, "merged-host-authorization.png"), frame.png);
      await writeFile(
        path.join(artifacts, "merged-host-authorization.bounds.json"),
        JSON.stringify(frame.elements.map((element) => element.bounds)),
      );
    }
    await authorize.click();
    await expect
      .poll(async () => {
        const job = await rpc<CronJob>(admin, "cron.get", { id: mergedRecipientJobId });
        return {
          owner: job.ownerProfileId,
          enabled: job.enabled,
          pending: job.pendingOwnerAuthorization,
        };
      })
      .toEqual({ owner: profiles[0], enabled: false, pending: undefined });
    await expect.poll(() => authorize.count()).toBe(0);
    await expect(
      rpc(admin, "cron.run", { id: mergedRecipientJobId, mode: "force", waitTimeoutMs: 30_000 }),
    ).resolves.toMatchObject({ run: { status: "ok" } });
  });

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
    expect(
      await rpc(admin, "cron.run", { id: job.id, mode: "force", waitTimeoutMs: 30_000 }),
    ).toMatchObject({ run: { status: "ok" } });
    expect(providerAuthorizations).toEqual(Array(2).fill("Bearer synthetic-owner-test"));
    expect(
      await readFile(path.join(instance.state.workspaceDir, "before-transfer.txt"), "utf8"),
    ).toBe("Authorized before transfer.");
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
    const authorize = alice.locator('[data-test-id="cron-authorize-owner-execution"]');
    await authorize.waitFor();
    expect(await admin.locator('[data-test-id="cron-authorize-owner-execution"]').count()).toBe(0);
    const adminNotice = admin.locator('[data-test-id="cron-owner-authorization-pending"]');
    await captureAccountProof(admin, adminNotice, "admin-pending");
    expect(await adminNotice.textContent()).toContain(
      "Gateway access that supports scheduled runs",
    );
    const adminResume = admin.locator('[data-test-id="cron-toggle-enabled"] input');
    expect(await adminResume.isDisabled()).toBe(true);
    await expect(
      rpc(admin, "cron.update", { id: job.id, patch: { enabled: true } }),
    ).rejects.toThrow();
    if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
      const artifacts = createControlUiE2eArtifactDir("automation-owner-after");
      const surface = alice.locator(".cron-page");
      const advanced = alice.locator('[data-test-id="cron-advanced"]');
      const revealOwner = !(await ownerPicker.isVisible());
      if (revealOwner) {
        await advanced.click();
      }
      const frame = await takeControlUiScreenshotFrame(alice, surface, [ownerPicker], {
        viewport: { width: 1440, height: 1000 },
        scrollTo: ownerPicker,
        animations: "disabled",
      });
      await writeFile(path.join(artifacts, "owner-editor.png"), frame.png);
      if (revealOwner) {
        await advanced.click();
      }
    }
    await alice.locator("#cron-name").fill("Unsaved owner draft");
    await authorize.click();
    const draftNotice = alice.getByText(
      "Save or discard your edits before authorizing future runs.",
      {
        exact: true,
      },
    );
    await draftNotice.waitFor();
    expect(await rpc<CronJob>(alice, "cron.get", { id: job.id })).toMatchObject({
      name: job.name,
      enabled: false,
      pendingOwnerAuthorization: { canAuthorize: true },
    });
    await alice.locator('[data-test-id="cron-cancel"]').click();
    await alice.locator('[data-test-id="cron-edit"]').click();
    await alice.locator("#cron-name").waitFor();
    expect(await alice.locator("#cron-name").inputValue()).toBe(job.name);
    await authorize.click();
    await expect
      .poll(async () => {
        const current = await rpc<CronJob>(alice, "cron.get", { id: job.id });
        return { enabled: current.enabled, pending: current.pendingOwnerAuthorization };
      })
      .toEqual({ enabled: false, pending: undefined });
    await expect.poll(() => authorize.count()).toBe(0);
    await expect.poll(() => adminResume.isDisabled()).toBe(false);
    await alice.locator("#cron-name").fill("Hourly ping edited by Alice");
    await alice.locator('[data-test-id="cron-submit"]').click();
    await expect
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).displayName)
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
      .poll(async () => (await rpc<CronJob>(admin, "cron.get", { id: job.id })).displayName)
      .toBe("Hourly ping edited by Bob");
    expect(await rpc<CronJob>(bob, "cron.get", { id: job.id })).toMatchObject({
      enabled: false,
      pendingOwnerAuthorization: { canAuthorize: true },
    });
    await bob.locator('[data-test-id="cron-authorize-owner-execution"]').click();
    await expect
      .poll(
        async () => (await rpc<CronJob>(bob, "cron.get", { id: job.id })).pendingOwnerAuthorization,
      )
      .toBeUndefined();
    await expect(rpc(alice, "cron.run", { id: job.id, mode: "force" })).rejects.toThrow();
    const sharedSession = "agent:main:owner-transfer-provider-proof";
    await rpc(bob, "sessions.create", { key: sharedSession, agentId: "main" });
    for (const sessionTarget of ["isolated", `session:${sharedSession}`]) {
      await rpc(bob, "cron.update", { id: job.id, patch: { sessionTarget } });
      const before = providerAuthorizations.length;
      expect(
        await rpc(bob, "cron.run", { id: job.id, mode: "force", waitTimeoutMs: 30_000 }),
      ).toMatchObject({ run: { status: "ok" } });
      expect(providerAuthorizations.slice(before)).toEqual(["Bearer synthetic-owner-test"]);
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
    for (const page of pages) {
      await suite.closeBrowserContext(page.context());
    }
    await instance.stopGateway();
    await withEnvAsync(instance.state.envVars, async () => {
      try {
        const stored = await loadCronStore(instance.state.statePath("cron", "jobs.json"));
        expect(stored.jobs.find((entry) => entry.id === job.id)?.operatorSource).toMatchObject({
          source: { kind: "gateway", snapshot: { profileId: profiles[2] } },
        });
        for (const id of ["legacy-ui-edit", "legacy-agent-edit"]) {
          const saved = stored.jobs.find((entry) => entry.id === id)!;
          expect(saved).toBeDefined();
          expect(saved.owner).toBeUndefined();
          expect(saved.ownerProfileId).toBe(profiles[0]);
          expect(saved.sessionTarget).toBe("session:" + legacyRunKey);
          expect(saved.scheduledToolPolicy).toEqual({ version: 1, mode: "trusted" });
          expect(saved.toolsAllowProvenance).toBeUndefined();
          expect(saved.operatorSource).toMatchObject({
            source: { kind: "gateway", snapshot: { profileId: profiles[0] } },
          });
        }
      } finally {
        closeOpenClawStateDatabaseForTest();
      }
    });
  }, 120_000);
});
