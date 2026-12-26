import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import * as sandbox from "../agents/sandbox/context.js";
import * as checkout from "../agents/worktrees/checkout-materialize.js";
import { git } from "../agents/worktrees/git-fixture.test-support.js";
import { captureWorktreeRegistryReadGuard } from "../agents/worktrees/registry-read.js";
import { deleteRegistryWorktree, updateRegistryWorktree } from "../agents/worktrees/registry.js";
import { captureWorktreeRunEndContext } from "../agents/worktrees/run-end-lifecycle.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { expireRemovedWorktree } from "../agents/worktrees/service.test-support.js";
import { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { abortActiveCronTaskRuns } from "../cron/service/active-run-cancellation.js";
import * as providerBackoff from "../cron/service/provider-backoff.js";
import { ReplyRunLifecycleAdmissionBlockedError } from "../sessions/session-controller.contracts.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";
import {
  resolveLocalWorkspaceOwner,
  withLocalWorkspaceProjection,
} from "./worker-environments/local-workspace-projection.js";

type RestoreGateway = {
  state: Awaited<ReturnType<typeof createProductState>>;
  env: ReturnType<typeof captureEnv>;
  failures: unknown[];
  providerServer: ReturnType<typeof productProvider>;
  startedByCase: boolean;
  gateway?: Awaited<ReturnType<typeof startGatewayWithClient>>;
  onRequest?: Parameters<typeof productProvider>[1];
  onEvent?: Parameters<typeof startGatewayWithClient>[0]["onEvent"];
};
let running: RestoreGateway | undefined;

async function stopRestoreGateway() {
  const stopped = running;
  running = undefined;
  if (!stopped) {
    return;
  }
  if (stopped.gateway) {
    await disconnectGatewayClient(stopped.gateway.client);
    await stopped.gateway.server.close({ reason: "worktree restore proof complete" });
  }
  await closeProvider(stopped.providerServer);
  stopped.env.restore();
  await stopped.state.cleanup();
  expect(stopped.failures).toEqual([]);
}

async function startRestoreGateway(group: string, startedByCase = false) {
  const state = await createProductState("chat-restore-worktree");
  // Vitest reverts vi.stubEnv before each test; these must last as long as the Gateway.
  const env = captureEnv(["OPENCLAW_TEST_FAST", "OPENCLAW_SKIP_CRON"]);
  setTestEnvValue("OPENCLAW_TEST_FAST", "0");
  if (group !== "plain") {
    setTestEnvValue("OPENCLAW_SKIP_CRON", "0");
  }
  const failures: unknown[] = [];
  const shared: RestoreGateway = {
    state,
    env,
    failures,
    startedByCase,
    providerServer: productProvider(failures, async (body, response) => {
      if (!shared.onRequest) {
        throw new Error("Unexpected provider request");
      }
      await shared.onRequest(body, response);
    }),
  };
  running = shared;
  const provider = buildMockOpenAiResponsesProvider(
    await listenProvider(shared.providerServer),
    "worktree-restore",
  );
  const model = productModelConfig(state.workspaceDir, provider);
  shared.gateway = await startGatewayWithClient({
    cfg: {
      agents: { defaults: { ...model.defaults, utilityModel: "", sandbox: { mode: "off" } } },
      models: model.models,
      cron: { enabled: group !== "plain" },
      ...(group === "interrupt" ? { messages: { queue: { mode: "interrupt" as const } } } : {}),
      plugins: { enabled: false, slots: { memory: "none" } },
      tools: { profile: "minimal" },
      gateway: { auth: { mode: "token", token: "synthetic-restore-worktree" } },
    },
    configPath: state.configPath,
    token: "synthetic-restore-worktree",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: (event) => shared.onEvent?.(event),
  });
  await shared.gateway.server.startupSettled;
  return shared;
}

it("reports an invalid snapshot instead of replacing it with a fresh checkout", async () => {
  const state = await createProductState("chat-removed-worktree");
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  const terminal = createDeferredCore<string>();
  const sessionKey = "agent:main:removed-worktree";
  const provider = buildMockOpenAiResponsesProvider("http://127.0.0.1:1", "removed-worktree");
  const model = productModelConfig(state.workspaceDir, provider);
  const cfg = {
    agents: { defaults: { ...model.defaults, sandbox: { mode: "all" as const } } },
    models: model.models,
    plugins: { enabled: false, slots: { memory: "none" } },
    gateway: { auth: { mode: "token" as const, token: "synthetic-removed-worktree" } },
  };
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  try {
    gateway = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token: "synthetic-removed-worktree",
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      mode: "backend",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      onEvent(event) {
        const payload = event.payload;
        if (
          event.event === "chat" &&
          isRecord(payload) &&
          payload.sessionKey === sessionKey &&
          payload.state === "error"
        ) {
          terminal.resolve(String(payload.errorMessage));
        }
      },
    });
    await gateway.server.startupSettled;
    const { client } = gateway;
    const created = await client.request<{ worktree: { id: string; path: string } }>(
      "sessions.create",
      {
        key: sessionKey,
        label: "Repair the Telegram final delivery custody lane for issue 182487",
        worktree: true,
        worktreeSource: "empty",
      },
    );
    expect(await client.request("worktrees.remove", { id: created.worktree.id })).toMatchObject({
      removed: true,
    });
    await updateRegistryWorktree(process.env, created.worktree.id, {
      snapshotRef: "refs/openclaw/snapshots/unavailable",
    });
    await expect(fs.access(created.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(loadSessionEntry({ sessionKey, agentId: "main" })?.archivedAt).toBeUndefined();
    using preparation = vi.spyOn(sandbox, "resolveSandboxContext");
    const scope = { sessionKey, agentId: "main" };
    const entry = loadSessionEntry(scope);
    if (!entry) {
      throw new Error("Created session is missing");
    }
    const activity = { lastInteractionAt: 100, lastActivityAt: 200 };
    await upsertSessionEntryCore(scope, { ...entry, ...activity });
    const refusal =
      'Session "Repair the Telegram final delivery cust…": its worktree was removed and could not be restored. Worktree snapshot is missing or invalid; restore the source repository snapshot before retrying. Send another message to retry, or start a new session.';
    for (const sourceTool of ["subagent_announce", "subagent_settle"]) {
      await expect(
        client.request(
          "agent",
          {
            sessionKey,
            expectedExistingSessionId: entry.sessionId,
            message: "The child was interrupted.",
            idempotencyKey: randomUUID(),
            inputProvenance: { kind: "inter_session", sourceTool },
          },
          { expectFinal: true },
        ),
      ).rejects.toThrow(refusal);
      expect(loadSessionEntry(scope)).toMatchObject(activity);
    }
    await expect(
      client.request(
        "agent",
        {
          sessionKey,
          expectedExistingSessionId: entry.sessionId,
          message: "Continue your original task.",
          idempotencyKey: randomUUID(),
          inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
        },
        { expectFinal: true },
      ),
    ).rejects.toThrow(refusal);
    await client.request("chat.send", {
      sessionKey,
      message: "Continue the task.",
      deliver: false,
      idempotencyKey: randomUUID(),
    });
    const errorMessage = await terminal.promise;
    expect(errorMessage).toContain(refusal);
    await expect(fs.access(created.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(preparation).not.toHaveBeenCalled();
    expect(loadSessionEntry(scope)?.lastInteractionAt).toBeGreaterThan(activity.lastInteractionAt);
    await expect(resolveLocalWorkspaceOwner({ cfg, agentId: "main", sessionKey })).rejects.toThrow(
      "Local sandbox managed workspace owner changed",
    );
  } finally {
    if (gateway) {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "removed worktree proof complete" });
    }
    vi.unstubAllEnvs();
    await state.cleanup();
  }
});

async function sendChannelMessage(sessionKey: string, text: string, replies: string[] = []) {
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      replies.push(payload.text ?? "");
    },
  });
  await dispatchInboundMessage({
    ctx: {
      Body: text,
      RawBody: text,
      From: "telegram:4321",
      To: "telegram:4321",
      ChatType: "direct",
      Provider: "telegram",
      Surface: "telegram",
      AccountId: "default",
      SenderId: "4321",
      SessionKey: sessionKey,
      InboundAccessAuthorized: true,
    },
    cfg: getRuntimeConfig(),
    dispatcher,
    replyOptions: { turnAdoptionLifecycle: { onAdopted() {} } },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  return replies;
}

const restoreTitle = "restores a removed workspace before running the next chat.send (%s)";

describe.each([
  {
    group: "plain",
    modes: [
      "snapshot",
      "fresh",
      "first-message",
      "protected-projection",
      "incognito",
      "archived-web",
      "archived-channel",
    ],
  },
  {
    group: "scheduled",
    modes: [
      "scheduled-restore",
      "scheduled-restore-two-messages",
      "scheduled-restore-fresh",
      "scheduled-restore-stop",
      "scheduled-restore-requeued",
      "scheduled-restore-cancelled",
      "scheduled-restore-detached",
      "scheduled-restore-history",
    ],
  },
  { group: "interrupt", modes: ["scheduled-restore-interrupt"] },
])("shared Gateway ($group)", ({ group, modes }) => {
  // The runtime test setup only preserves the plugin registry of a Gateway started in beforeAll.
  beforeAll(async () => {
    await startRestoreGateway(group);
  });
  afterEach(async ({ task }) => {
    // A failed or timed-out case may still have work running, so later cases start their own Gateway.
    if (task.result?.state === "fail" || running?.failures.length || running?.startedByCase) {
      vi.restoreAllMocks();
      await stopRestoreGateway();
    }
  });
  afterAll(stopRestoreGateway);

  it.each(modes)(restoreTitle, { timeout: 90_000 }, async (mode) => {
    const scheduled = mode.startsWith("scheduled-restore");
    const shared = running ?? (await startRestoreGateway(group, true));
    const { state, failures } = shared;
    const { client } = shared.gateway!;
    const requests: string[] = [];
    const finishScheduledTurn = createDeferredCore();
    if (mode !== "scheduled-restore-interrupt") {
      finishScheduledTurn.resolve();
    }
    let scheduledFile: string | undefined;
    shared.onRequest = async (body, response) => {
      requests.push(body);
      if (scheduledFile && body.includes("Run the scheduled check.")) {
        const changedFile = scheduledFile;
        scheduledFile = undefined;
        await fs.appendFile(changedFile, "changed by the scheduled run\n");
        await finishScheduledTurn.promise;
      }
      writeOpenAiResponsesText(response, {
        text: "Continued the saved task.",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    };
    const incognito = mode === "incognito";
    const sessionKey = `agent:main:dashboard:${incognito ? "incognito-" : ""}${mode}`;
    const workspaceStates: unknown[] = [];
    let failed = createDeferredCore<string>();
    shared.onEvent = (event) => {
      const payload = event.payload;
      if (!isRecord(payload) || payload.sessionKey !== sessionKey) {
        return;
      }
      if (event.event === "sessions.changed" && isRecord(payload.session)) {
        workspaceStates.push(payload.session.worktreeState);
      }
      if (event.event === "chat" && (payload.state === "error" || payload.state === "final")) {
        failed.resolve(String(payload.errorMessage));
      }
    };
    const archived = mode.startsWith("archived-");
    try {
      if (archived) {
        await fs.mkdir(state.workspaceDir, { recursive: true });
        await git(state.workspaceDir, "init", "-b", "main");
        await git(state.workspaceDir, "config", "user.name", "OpenClaw Test");
        await git(state.workspaceDir, "config", "user.email", "openclaw-test@example.invalid");
        await git(state.workspaceDir, "commit", "--allow-empty", "-m", "initial");
      }
      const created = await client.request<{ worktree: { id: string; path: string } }>(
        "sessions.create",
        {
          key: sessionKey,
          incognito,
          label: `Synthetic workspace restore ${mode}`,
          worktree: true,
          ...(archived ? {} : { worktreeSource: "empty" }),
        },
      );
      await client.request("sessions.subscribe", {});
      if (mode !== "first-message") {
        const initial = await client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Prepare the empty workspace.",
          deliver: false,
          idempotencyKey: randomUUID(),
        });
        expect(
          await client.request(
            "agent.wait",
            { runId: initial.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          ),
        ).toMatchObject({ status: "ok" });
        await failed.promise;
        failed = createDeferredCore<string>();
        expect(requests).toHaveLength(1);
      }
      const requestsBeforeRemoval = requests.length;
      const saved = path.join(created.worktree.path, "saved-task.txt");
      await fs.writeFile(saved, "saved work survives cleanup\n");
      expect(await client.request("worktrees.remove", { id: created.worktree.id })).toMatchObject({
        removed: true,
      });
      let uniqueFile: string | undefined;
      if (mode === "protected-projection") {
        await client.request("worktrees.restore", { id: created.worktree.id });
        using owner = await resolveLocalWorkspaceOwner({ cfg: {}, agentId: "main", sessionKey });
        if (!owner) {
          throw new Error("Created workspace has no projection owner");
        }
        const projection = await withLocalWorkspaceProjection(owner, (view) => view.prepare());
        uniqueFile = path.join(projection, "projection-only.txt");
        await fs.writeFile(uniqueFile, "unique projection bytes\n");
        expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
          session: { worktreeState: "ready" },
        });
        const parent = path.dirname(created.worktree.path);
        await fs.rename(parent, `${parent}-offline`);
        try {
          await expect(client.request("sessions.diff", { sessionKey })).rejects.toThrow(
            "Reconnect or mount the original storage",
          );
          const { sessionId } = loadSessionEntry({ agentId: "main", sessionKey })!;
          await client.request("sessions.patch", {
            key: sessionKey,
            expectedSessionId: sessionId,
            archived: true,
          });
          const replies = await sendChannelMessage(sessionKey, "Continue while disconnected.");
          expect(replies.join(" ")).toContain("Reconnect or mount the original storage");
          failed = createDeferredCore<string>();
        } finally {
          await fs.rename(`${parent}-offline`, parent);
        }
        await fs.rename(created.worktree.path, `${created.worktree.path}-held`);
      }
      const noticeLost =
        mode === "scheduled-restore-requeued" || mode === "scheduled-restore-cancelled";
      const recordsHistory = mode === "scheduled-restore-history";
      const detached = mode === "scheduled-restore-detached" || recordsHistory;
      if (mode === "fresh" || mode === "scheduled-restore-fresh" || noticeLost || detached) {
        await updateRegistryWorktree(process.env, created.worktree.id, { snapshotRef: undefined });
      }
      if (archived) {
        const { sessionId } = loadSessionEntry({ agentId: "main", sessionKey })!;
        const target = { key: sessionKey, expectedSessionId: sessionId };
        await client.request("sessions.patch", { ...target, archived: true });
        await expireRemovedWorktree(created.worktree);
        const replies: string[] = [];
        if (mode === "archived-web") {
          await client.request("sessions.patch", { ...target, archived: false });
          await expect(fs.access(created.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
          const run = await client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message: "Continue the archived task.",
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          expect(
            await client.request(
              "agent.wait",
              { runId: run.runId, timeoutMs: 30_000 },
              { timeoutMs: 35_000 },
            ),
          ).toMatchObject({ status: "ok" });
        } else {
          replies.push(...(await sendChannelMessage(sessionKey, "Continue the archived task.")));
          expect(replies).toEqual(["Continued the saved task."]);
        }
        expect(failures).toEqual([]);
        expect(requests).toHaveLength(requestsBeforeRemoval + 1);
        expect(requests.at(-1)!.split("workspace was recreated")).toHaveLength(2);
        expect(loadSessionEntry({ agentId: "main", sessionKey })?.archivedAt).toBeUndefined();
        await fs.access(created.worktree.path);
        await expect(fs.access(saved)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      if (detached) {
        const job = await client.request<{ id: string }>("cron.add", {
          name: "Synthetic detached check",
          agentId: "main",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "isolated",
          sessionKey,
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "Run the scheduled check." },
        });
        for (const finishedRuns of [1, 2]) {
          await client.request("cron.run", { id: job.id, mode: "force" });
          await vi.waitFor(
            async () => {
              const { entries } = await client.request<{ entries: Array<{ status: string }> }>(
                "cron.runs",
                { id: job.id },
              );
              expect(entries.map(({ status }) => status)).toEqual(
                Array.from({ length: finishedRuns }, () => "ok"),
              );
            },
            { timeout: 30_000, interval: 100 },
          );
          if (recordsHistory) {
            const { entries } = await client.request<{ entries: Array<{ sessionKey: string }> }>(
              "cron.runs",
              { id: job.id },
            );
            const history = await client.request<{
              messages: Array<{ content?: unknown; text?: unknown }>;
            }>("chat.history", { sessionKey: entries[0]!.sessionKey.replace(/:run:.*$/u, "") });
            const shown = history.messages.map(({ content, text }) =>
              JSON.stringify([content, text]),
            );
            const prompt = shown.find((message) => message.includes("Run the scheduled check."));
            expect(prompt, JSON.stringify([entries, shown])).toBeDefined();
            expect(prompt).not.toContain("[cron:");
            expect(shown.join("\n")).not.toContain("workspace was recreated");
            expect(requests.at(-1)!.split("workspace was recreated")).toHaveLength(2);
            expect(failures).toEqual([]);
            return;
          }
        }
        const run = await client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Continue after the scheduled check.",
          deliver: false,
          idempotencyKey: randomUUID(),
        });
        // Finish the run before the next case uses this Gateway.
        expect(
          await client.request(
            "agent.wait",
            { runId: run.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          ),
        ).toMatchObject({ status: "ok" });
        expect(requests).toHaveLength(requestsBeforeRemoval + 3);
        const turns = requests.slice(requestsBeforeRemoval);
        expect(turns[0]).toContain("Run the scheduled check.");
        expect(turns[1]).toContain("Run the scheduled check.");
        expect(turns[2]).toContain("Continue after the scheduled check.");
        await fs.access(created.worktree.path);
        expect(turns.map((body) => body.split("workspace was recreated").length - 1)).toEqual([
          1, 0, 1,
        ]);
        expect(failures).toEqual([]);
        return;
      }
      if (scheduled) {
        scheduledFile = saved;
        const changedContent = `${mode === "scheduled-restore-fresh" ? "" : "saved work survives cleanup\n"}changed by the scheduled run\n`;
        const restoring = createDeferredCore();
        const finishRestore = createDeferredCore();
        const materializeCheckout = checkout.materializeManagedWorktree;
        using materialize = vi
          .spyOn(checkout, "materializeManagedWorktree")
          .mockImplementation(async (...args) => {
            restoring.resolve();
            await finishRestore.promise;
            return await materializeCheckout(...args);
          });
        const slotRefused = vi.fn();
        const createCharge = providerBackoff.createCronExtraRunCharge;
        using chargeSpy = vi
          .spyOn(providerBackoff, "createCronExtraRunCharge")
          .mockImplementation((...args) => {
            const charge = createCharge(...args);
            return {
              ...charge,
              tryStart(target) {
                if (mode === "scheduled-restore-requeued" && !slotRefused.mock.calls.length) {
                  slotRefused();
                  return false;
                }
                return charge.tryStart(target);
              },
            };
          });
        const restoreWorktree = managedWorktrees.restore.bind(managedWorktrees);
        using restoreSpy =
          mode === "scheduled-restore-cancelled"
            ? vi.spyOn(managedWorktrees, "restore").mockImplementation(async (input) => {
                const restored = await restoreWorktree(input);
                abortActiveCronTaskRuns(new Error("Stopped after the restore"));
                return restored;
              })
            : undefined;
        try {
          const job = await client.request<{ id: string }>("cron.add", {
            name: "Synthetic workspace check",
            agentId: "main",
            schedule: { kind: "every", everyMs: 86_400_000 },
            sessionTarget: `session:${sessionKey}`,
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "agentTurn", message: "Run the scheduled check." },
          });
          await client.request("cron.run", { id: job.id, mode: "force" });
          await restoring.promise;
          if (mode === "scheduled-restore-requeued") {
            finishRestore.resolve();
            await vi.waitFor(() => expect(requests).toHaveLength(requestsBeforeRemoval + 1), {
              timeout: 30_000,
            });
            expect(chargeSpy).toHaveBeenCalled();
            expect(slotRefused).toHaveBeenCalledOnce();
            expect(requests.at(-1)).toContain("Run the scheduled check.");
            expect(requests.at(-1)!.split("workspace was recreated")).toHaveLength(2);
            // Finish the run before the next case uses this Gateway.
            await vi.waitFor(
              async () =>
                expect(await client.request("cron.runs", { id: job.id })).toMatchObject({
                  entries: [{ status: "ok" }],
                }),
              { timeout: 30_000, interval: 100 },
            );
            return;
          }
          if (mode === "scheduled-restore-interrupt") {
            using restore = vi.spyOn(managedWorktrees, "restore");
            // This race is on main too: background-session-result.ts briefly blocks new turns while
            // it stores the interrupted run's result. Remove the resend with that fix.
            const replies: string[] = [];
            const reply = sendChannelMessage(sessionKey, "Do this instead.", replies).catch(
              async (error: unknown) => {
                if (
                  !(error instanceof ReplyRunLifecycleAdmissionBlockedError) ||
                  error.message !== `Session "${sessionKey}" changed during turn admission. Retry.`
                ) {
                  throw error;
                }
                console.warn("interrupt resent after a refused turn admission");
                return await sendChannelMessage(sessionKey, "Do this instead.", replies);
              },
            );
            await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce(), { timeout: 10_000 });
            finishRestore.resolve();
            expect(await reply).toEqual(["Continued the saved task."]);
            expect(materialize).toHaveBeenCalledOnce();
            expect(requests.at(-1)).toContain("Do this instead.");
            expect(requests.filter((body) => body.includes("Do this instead."))).toHaveLength(1);
            const { messages } = await client.request<{ messages: Array<{ role: string }> }>(
              "chat.history",
              { sessionKey },
            );
            expect(
              messages.filter(
                (message) =>
                  message.role === "user" && JSON.stringify(message).includes("Do this instead."),
              ),
            ).toHaveLength(1);
            expect(await fs.readFile(saved, "utf8")).toContain("saved work survives cleanup\n");
            return;
          }
          const run = await client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message: "Continue after the scheduled check.",
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          await vi.waitFor(
            async () =>
              expect(await client.request("chat.history", { sessionKey })).toMatchObject({
                pendingInputs: {
                  items: [expect.objectContaining({ runId: run.runId, queued: true })],
                },
              }),
            { timeout: 10_000 },
          );
          expect(requests).toHaveLength(requestsBeforeRemoval);
          if (mode === "scheduled-restore-stop") {
            expect(
              await client.request("chat.abort", { sessionKey, runId: run.runId }),
            ).toMatchObject({ aborted: true });
          }
          const second =
            mode === "scheduled-restore-two-messages" || mode === "scheduled-restore-stop"
              ? await client.request<{ runId: string }>("chat.send", {
                  sessionKey,
                  message: "Then summarize the result.",
                  deliver: false,
                  idempotencyKey: randomUUID(),
                })
              : undefined;
          finishRestore.resolve();
          const answeredRuns =
            mode === "scheduled-restore-stop" ? [second!] : second ? [run, second] : [run];
          for (const { runId } of answeredRuns) {
            const deadline = Date.now() + 30_000;
            let result: { status: string };
            do {
              const timeoutMs = Math.max(1, deadline - Date.now());
              result = await client.request<{ status: string }>(
                "agent.wait",
                { runId, timeoutMs },
                { timeoutMs: timeoutMs + 5_000 },
              );
              if (result.status === "pending") {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 50);
                });
              }
            } while (result.status === "pending" && Date.now() < deadline);
            expect(result).toMatchObject({ status: "ok" });
          }
        } finally {
          finishRestore.resolve();
          finishScheduledTurn.resolve();
        }
        expect(materialize).toHaveBeenCalledOnce();
        expect(failures).toEqual([]);
        const turns = requests.slice(requestsBeforeRemoval);
        if (mode === "scheduled-restore-cancelled") {
          expect(restoreSpy).toHaveBeenCalledOnce();
          expect(turns).toHaveLength(1);
          expect(turns[0]).toContain("Continue after the scheduled check.");
          expect(turns[0]).not.toContain("Run the scheduled check.");
          expect(turns[0]!.split("workspace was recreated")).toHaveLength(2);
          return;
        }
        expect(turns[0]).toContain("Run the scheduled check.");
        expect(turns[0]).not.toContain("Continue after the scheduled check.");
        expect(await fs.readFile(saved, "utf8")).toBe(changedContent);
        if (mode === "scheduled-restore-stop") {
          expect(turns).toHaveLength(2);
          expect(turns[1]).toContain("Then summarize the result.");
          expect(turns[1]).not.toContain("Continue after the scheduled check.");
          return;
        }
        if (mode === "scheduled-restore-two-messages") {
          expect(turns).toHaveLength(3);
          expect(turns[1]).toContain("Continue after the scheduled check.");
          expect(turns[1]).not.toContain("Then summarize the result.");
          expect(turns[2]).toContain("Then summarize the result.");
          return;
        }
        const answered = turns.filter((body) =>
          body.includes("Continue after the scheduled check."),
        );
        expect(answered).toEqual([turns.at(-1)]);
        expect(answered[0]).toContain(created.worktree.path);
        expect(turns[0]!.split("workspace was recreated")).toHaveLength(
          mode === "scheduled-restore-fresh" ? 2 : 1,
        );
        expect(answered[0]!.split("Continued the saved task.").at(-1)).not.toContain(
          "workspace was recreated",
        );
        const { messages } = await client.request<{ messages: Array<{ role: string }> }>(
          "chat.history",
          { sessionKey },
        );
        expect(
          messages.filter(
            (message) =>
              message.role === "user" &&
              JSON.stringify(message).includes("Continue after the scheduled check."),
          ),
        ).toHaveLength(1);
        return;
      }
      if (mode !== "protected-projection") {
        workspaceStates.length = 0;
        using materialize = vi.spyOn(checkout, "materializeManagedWorktree");
        const run = await client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Continue the saved task.",
          deliver: false,
          idempotencyKey: randomUUID(),
        });
        expect(
          await client.request(
            "agent.wait",
            { runId: run.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          ),
        ).toMatchObject({ status: "ok" });
        expect(materialize).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(requestsBeforeRemoval + 1);
        expect(failures).toEqual([]);
        await vi.waitFor(() => expect(workspaceStates).toContain("ready"));
        if (mode === "first-message") {
          expect(
            loadSessionEntry({ agentId: "main", sessionKey })?.sessionDiffBaseline,
          ).toBeDefined();
        }
        await fs.access(created.worktree.path);
        if (mode === "fresh") {
          await expect(fs.access(saved)).rejects.toMatchObject({ code: "ENOENT" });
          expect(requests.at(-1)).toContain("workspace was recreated");
        } else {
          expect(await fs.readFile(saved, "utf8")).toBe("saved work survives cleanup\n");
          expect(requests.at(-1)).not.toContain("workspace was recreated");
        }
        return;
      }
      using restore = vi.spyOn(managedWorktrees, "restore");
      await client.request("chat.send", {
        sessionKey,
        message: "Continue the protected task.",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      expect(await failed.promise).toContain("Ask an admin to recover those files");
      expect(restore).not.toHaveBeenCalled();
      await vi.waitFor(
        async () =>
          expect(await client.request("chat.history", { sessionKey, limit: 1 })).toMatchObject({
            messages: [
              {
                openclawRunError: {
                  presentation: {
                    description: expect.stringContaining("Ask an admin to recover those files"),
                  },
                },
              },
            ],
          }),
        { timeout: 10_000 },
      );
      const { messages } = await client.request<{ messages: Array<{ role: string }> }>(
        "chat.history",
        { sessionKey },
      );
      expect(
        messages.filter(
          (message) =>
            message.role === "user" &&
            JSON.stringify(message).includes("Continue the protected task."),
        ),
      ).toHaveLength(1);
      expect(requests).toHaveLength(requestsBeforeRemoval);
      await expect(fs.access(saved)).rejects.toMatchObject({ code: "ENOENT" });
      const described = await client.request<{ session: { key: string; worktreeState?: string } }>(
        "sessions.describe",
        { key: sessionKey },
      );
      const sidebar = await client.request<{
        sessions: Array<{ key: string; worktreeState?: string }>;
      }>("sessions.list", { rowMode: "sidebar" });
      for (const row of [
        described.session,
        sidebar.sessions.find((item) => item.key === sessionKey),
      ]) {
        expect(row).toMatchObject({ key: sessionKey });
        expect(row?.worktreeState).toBeUndefined();
      }
      const restoreTarget = {
        id: created.worktree.id,
        ownerKind: "session" as const,
        ownerId: sessionKey,
      };
      const checkRestoreOwner = captureWorktreeRegistryReadGuard(
        captureWorktreeRunEndContext(process.env),
        "exact-owner",
        restoreTarget,
      );
      await expect(client.request("sessions.diff", { sessionKey })).rejects.toThrow(
        "worktree was removed",
      );
      checkRestoreOwner(restoreTarget);
      await expect(
        client.request("worktrees.restore", { id: created.worktree.id }),
      ).rejects.toThrow("local workspace projection");
      expect(await fs.readFile(uniqueFile!, "utf8")).toBe("unique projection bytes\n");
      await fs.rename(`${created.worktree.path}-held`, created.worktree.path);
      expect(await sendChannelMessage(sessionKey, "Continue after recovery.")).toEqual([
        "Continued the saved task.",
      ]);
      expect(requests).toHaveLength(requestsBeforeRemoval + 1);
      expect(restore).toHaveBeenCalledOnce();
      await client.request("worktrees.restore", { id: created.worktree.id });
      expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
        session: { worktreeState: "ready" },
      });
      expect(await fs.readFile(uniqueFile!, "utf8")).toBe("unique projection bytes\n");
    } finally {
      shared.onRequest = undefined;
      shared.onEvent = undefined;
    }
  });

  if (group === "plain") {
    it(
      "recovers missing registry records: re-adopts live checkouts, restores fresh checkouts when source exists, and marks unavailable when source is gone",
      recoverMissingRegistryRecords,
    );
  }
});

async function recoverMissingRegistryRecords() {
  const shared = running ?? (await startRestoreGateway("plain", true));
  const { client } = shared.gateway!;
  const sessionKey = "agent:main:dashboard:missing-registry-record";
  const renamed = createDeferredCore<unknown>();
  shared.onEvent = (event) => {
    const payload = event.payload;
    if (
      event.event === "sessions.changed" &&
      isRecord(payload) &&
      payload.sessionKey === sessionKey &&
      isRecord(payload.session) &&
      payload.session.label === "Renamed recovery session"
    ) {
      renamed.resolve(payload.session);
    }
  };
  try {
    const created = await client.request<{
      worktree: { id: string; path: string; branch: string };
    }>("sessions.create", {
      key: sessionKey,
      label: "Missing registry recovery",
      worktree: true,
      worktreeSource: "empty",
    });
    const localFile = path.join(created.worktree.path, "local-work.txt");
    await fs.writeFile(localFile, "keep local work\n");

    await deleteRegistryWorktree(process.env, created.worktree.id);
    expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
      session: { worktreeState: "ready" },
    });
    expect(await fs.readFile(localFile, "utf8")).toBe("keep local work\n");

    const boundRepoRoot = loadSessionEntry({ agentId: "main", sessionKey })!.worktree!.repoRoot;
    await fs.unlink(localFile);
    await git(boundRepoRoot, "worktree", "remove", "--", created.worktree.path);
    await deleteRegistryWorktree(process.env, created.worktree.id);
    expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
      session: { worktreeState: "removed-fresh" },
    });
    await client.request("sessions.subscribe", {});
    await client.request("sessions.patch", { key: sessionKey, label: "Renamed recovery session" });
    expect(await renamed.promise).toMatchObject({ worktreeState: "removed-fresh" });
    expect(
      await client.request("worktrees.restore", { id: created.worktree.id, sessionKey }),
    ).toMatchObject({
      id: created.worktree.id,
      path: created.worktree.path,
    });
    expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
      session: { worktreeState: "ready" },
    });
    await fs.access(created.worktree.path);

    expect(await client.request("worktrees.remove", { id: created.worktree.id })).toMatchObject({
      removed: true,
    });
    await deleteRegistryWorktree(process.env, created.worktree.id);
    await fs.rm(boundRepoRoot, { recursive: true, force: true });
    expect(await client.request("sessions.describe", { key: sessionKey })).toMatchObject({
      session: { worktreeState: "unavailable" },
    });
  } finally {
    shared.onEvent = undefined;
  }
}
