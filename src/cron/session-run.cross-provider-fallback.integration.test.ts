import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDefaultIsolatedRunner,
} from "../../test/helpers/cron/service-regression-fixtures.js";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import {
  removeAuthProfilesAcrossOwnerStores,
  setAuthProfileOrder,
} from "../agents/auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import "../llm/ai-transport-host.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { resetSessionControllerStateForTest } from "../sessions/session-lifecycle-admission.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  apiKeyProfile,
  completedSse,
  listenLoopbackProvider,
  loopbackModelRuntime,
  loopbackProviderConfig,
  QUOTA_EXHAUSTED_BODY,
} from "./cross-provider-fallback.test-support.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { captureCronInferenceBinding } from "./inference-binding.runtime.js";
import { resolveCronRunErrorReason } from "./run-error-reason.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import type { DeferredCronNotifications } from "./service/state.js";
import { applyJobResult } from "./service/timer-outcomes.js";
import { runCronSessionTurn } from "./session-run.js";
import type { CronStoredJob } from "./types.js";

// Session-target jobs run through the reply runner rather than the isolated executor; both
// must honor each provider's recorded account on fallback. Provider HTTP is loopback only.

await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const sessionKey = "agent:main:fallback-target";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  resetSessionControllerStateForTest();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

type FallbackRun = {
  hits: { primary: string[]; backup: string[] };
  job: CronStoredJob;
  result: Awaited<ReturnType<typeof runCronSessionTurn>>;
  /** Signs in to a second account on the job's provider, then runs the next occurrence. */
  signInOtherAndRun: () => ReturnType<typeof runCronSessionTurn>;
};

// Account B on the recorded provider; the chat order prefers it over the recorded account A.
const otherAccount = apiKeyProfile("openai:other", "key-other");

async function runSessionFallback(
  params: {
    primary: "live" | "removed" | "replaced" | "removed, other present" | "other signed in after";
    backup?: "answers" | "fails" | "none";
  },
  check: (run: FallbackRun) => void | Promise<void>,
) {
  await withOpenClawTestState(
    {
      label: "cron-session-cross-provider",
      // Both providers are loopback fixtures, not destinations for the host proxy.
      env: {
        OPENAI_API_KEY: undefined,
        HTTP_PROXY: undefined,
        HTTPS_PROXY: undefined,
        ALL_PROXY: undefined,
        http_proxy: undefined,
        https_proxy: undefined,
        all_proxy: undefined,
        NODE_USE_ENV_PROXY: undefined,
      },
    },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      const hits = { primary: [] as string[], backup: [] as string[] };
      const primary = await listenLoopbackProvider((req, res) => {
        req.resume();
        const authorization = String(req.headers.authorization);
        hits.primary.push(authorization);
        // The recorded key is out of quota; any other account on this provider answers.
        if (authorization === "Bearer key-primary") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(QUOTA_EXHAUSTED_BODY);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(completedSse("gpt-4.1", "served by primary provider"));
      });
      const backup = await listenLoopbackProvider((req, res) => {
        req.resume();
        hits.backup.push(String(req.headers.authorization));
        if (params.backup === "fails") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(QUOTA_EXHAUSTED_BODY);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(completedSse("gpt-4.1", "served by backup provider"));
      });
      try {
        const cfg: OpenClawConfig = {
          plugins: { allow: ["openai"], slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: { deny: ["*"] },
          auth: {
            profiles: {
              "openai:primary": { provider: "openai", mode: "api_key" },
              "openai:other": { provider: "openai", mode: "api_key" },
              "backup:main": { provider: "backup", mode: "api_key" },
              "backup:other": { provider: "backup", mode: "api_key" },
            },
          },
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              model: {
                primary: "openai/gpt-4.1",
                fallbacks: params.backup === "none" ? [] : ["backup/gpt-4.1"],
              },
              models: {
                "openai/gpt-4.1": loopbackModelRuntime,
                "backup/gpt-4.1": loopbackModelRuntime,
              },
            },
          },
          models: {
            mode: "replace",
            providers: {
              openai: loopbackProviderConfig(primary.url),
              backup: loopbackProviderConfig(backup.url),
            },
          },
        };
        const otherFromStart =
          params.primary === "replaced" || params.primary === "removed, other present";
        await persistAuthProfileBatch({
          profiles: [
            apiKeyProfile("openai:primary", "key-primary"),
            ...(otherFromStart ? [otherAccount] : []),
            apiKeyProfile("backup:main", "key-backup"),
            apiKeyProfile("backup:other", "key-backup-other"),
          ],
        });
        if (otherFromStart || params.primary === "other signed in after") {
          await setAuthProfileOrder({
            agentDir: state.agentDir(),
            provider: "openai",
            order: ["openai:other", "openai:primary"],
          });
        }
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await replaceSessionEntry(
          { agentId: "main", sessionKey },
          {
            sessionId: "fallback-conversation",
            updatedAt: Date.now(),
            sessionStartedAt: Date.now(),
          },
        );
        const model = "openai/gpt-4.1@openai:primary";
        const binding = await captureCronInferenceBinding({ cfg, agentId: "main", model });
        if (!binding) {
          throw new Error("Expected a recorded primary account");
        }
        if (params.primary !== "live") {
          expect(
            await removeAuthProfilesAcrossOwnerStores({ profileIds: ["openai:primary"] }),
          ).toBe(true);
        }
        if (params.primary === "replaced") {
          // Signing in again under the same id starts a new authorization.
          await persistAuthProfileBatch({
            profiles: [apiKeyProfile("openai:primary", "key-primary-again")],
          });
        }
        if (params.primary === "other signed in after") {
          await persistAuthProfileBatch({ profiles: [otherAccount] });
        }
        // The fallback provider records no account, so it follows its live order.
        await setAuthProfileOrder({
          agentDir: state.agentDir(),
          provider: "backup",
          order: ["backup:other", "backup:main"],
        });
        clearRuntimeAuthProfileStoreSnapshots();
        const job: CronStoredJob = {
          ...makeCronJob({
            id: "session-fallback",
            agentId: "main",
            sessionTarget: `session:${sessionKey}`,
            wakeMode: "now",
            schedule: { kind: "every", everyMs: 30 * 60_000 },
            delivery: { mode: "none" },
            // Created from a conversation: its failures would ask that conversation's agent.
            owner: { sessionKey },
            payload: { kind: "agentTurn", message: "Reply.", model },
          }),
          inferenceBinding: binding,
        };
        const runTurn = () =>
          runCronSessionTurn({
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            cfg,
            agentId: "main",
            sessionKey,
            job,
            text: "Reply.",
            admissionSource: "operator-schedule",
            deliveryAttemptFence: null,
            abortSignal: new AbortController().signal,
            assertCurrent() {},
          });
        const result = await runTurn();
        await check({
          hits,
          job,
          result,
          async signInOtherAndRun() {
            await persistAuthProfileBatch({ profiles: [otherAccount] });
            clearRuntimeAuthProfileStoreSnapshots();
            return await runTurn();
          },
        });
      } finally {
        await resetPreparedModelRuntimeSnapshotsForTest();
        await primary.close();
        await backup.close();
      }
    },
  );
}

it.each(["live", "removed"] as const)(
  "a session-target job fails over to another provider's live account (%s)",
  async (primary) => {
    await runSessionFallback({ primary }, ({ hits, result }) => {
      // A removed recorded account refuses only its own candidate; it is never replaced.
      expect(hits.primary).toEqual(primary === "live" ? ["Bearer key-primary"] : []);
      expect(result.status, result.error).toBe("ok");
      expect(result.errorClassification).toBeUndefined();
      expect(hits.backup).toEqual(["Bearer key-backup-other"]);
    });
  },
);

function applyRun({ job, result }: FallbackRun) {
  const startedAt = Date.now();
  const state = createCronRegressionState({
    storePath: "/tmp/cron-session-fallback.json",
    nowMs: () => startedAt,
    runIsolatedAgentJob: createDefaultIsolatedRunner(),
  });
  const deferredNotifications: DeferredCronNotifications = [];
  const apply = () =>
    applyJobResult(
      state,
      job,
      {
        ...result,
        startedAt,
        endedAt: startedAt + 10,
        errorReason: resolveCronRunErrorReason(
          result.error,
          result.provider,
          result.errorClassification,
        ),
      },
      { deferredNotifications },
    );
  apply();
  return { apply, deferredNotifications, startedAt };
}

it.each([
  // The recorded account exists again, so it outranks the chat order's first account.
  ["replaced", "Bearer key-primary-again"],
  ["removed, other present", "Bearer key-other"],
  ["other signed in after", "Bearer key-other"],
] as const)("runs a job whose recorded account was %s with %s", async (primary, authorization) => {
  await runSessionFallback({ primary, backup: "none" }, (run) => {
    expect(run.result.status, run.result.error).toBe("ok");
    expect(run.hits.primary).toEqual([authorization]);
    const { deferredNotifications } = applyRun(run);
    expect(run.job.enabled).toBe(true);
    expect(deferredNotifications).toEqual([]);
  });
});

it("keeps a job with no usable account on its schedule and alerts once without a model turn", async () => {
  await runSessionFallback({ primary: "removed", backup: "none" }, async (run) => {
    expect(run.hits.primary).toEqual([]);
    expect(run.result.status).toBe("error");
    const { apply, deferredNotifications, startedAt } = applyRun(run);
    expect(run.job.enabled).toBe(true);
    expect(run.job.state.autoDisabled).toBeUndefined();
    expect(run.job.state.nextRunAtMs).toBeGreaterThan(startedAt);
    // A plain alert, not a repair turn on the owner conversation's model.
    expect(deferredNotifications.map((item) => item.kind)).toEqual(["failure-alert"]);
    const [alert] = deferredNotifications;
    expect(alert?.kind === "failure-alert" ? alert.payload.text : "").toBe(
      [
        'Automation "test" failed',
        "Cause: auth",
        "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
        "OpenClaw will check again on a later scheduled run.",
      ].join("\n"),
    );
    // The same failure at the next occurrence sends nothing new.
    apply();
    expect(deferredNotifications).toHaveLength(1);
    expect(run.job.enabled).toBe(true);
    // The next occurrence after a sign-in runs with no other command.
    const next = await run.signInOtherAndRun();
    expect(next.status, next.error).toBe("ok");
    expect(run.hits.primary).toEqual(["Bearer key-other"]);
  });
});

it("keeps retrying when a fallback on another provider failed for a reason that can pass", async () => {
  await runSessionFallback({ primary: "removed", backup: "fails" }, (run) => {
    expect(run.hits.backup.length).toBeGreaterThan(0);
    expect(run.result.status).toBe("error");
    const { deferredNotifications, startedAt } = applyRun(run);
    expect(run.job.enabled).toBe(true);
    expect(run.job.state.nextRunAtMs).toBeGreaterThan(startedAt);
    expect(deferredNotifications.filter((item) => item.kind === "auto-disabled")).toEqual([]);
    expect(run.job.state.autoDisabled).toBeUndefined();
  });
});
