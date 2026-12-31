import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { harnessRegistry } from "../agents/model-catalog-fixtures.test-support.js";
import { insertRegistryWorktree, updateRegistryWorktree } from "../agents/worktrees/registry.js";
import { makeWorktreeRecord } from "../agents/worktrees/service.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import { registerAgentRunCapacityWait } from "../infra/agent-run-capacity-wait.js";
import {
  clearAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { applyLoggingConfig, resetLogger } from "../logging/logger.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import type {
  RuntimeSessionFactsSelection,
  RuntimeSessionFactsSelectionResult,
} from "../plugins/runtime/types-session-facts.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as admission from "../state/agent-database-admission.js";
import { emitUserProfilesChanged } from "../state/user-profile-events.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createFixture, sessionKey } from "./control-ui-session-pr-access.test-support.js";
import { bumpGatewayAccessRevision } from "./gateway-access-revision.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import {
  captureRpcTargetForTest,
  registerRpcSourceForTest,
} from "./server-methods/rpc-source-fixtures.test-support.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { publishTranscriptFields } from "./session-row-projection-record.js";
import * as transcriptBackfill from "./session-row-transcript-backfill.js";
import * as sharingRead from "./session-sharing-read.js";
import { claimRpcSourceForTest } from "./test-helpers.rpc-source.js";

type Fixture = Awaited<ReturnType<typeof createFixture>>;
let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
const runtime = createPluginRuntime();
const observerDigest = {
  health: "done" as const,
  headline: "Ready for review",
  assessment: "The change is complete and awaits review.",
  revision: 3,
};

afterAll(async () => {
  await state?.cleanup();
});

async function withFixture(
  run: (fixture: Fixture, facts: ReturnType<typeof bindFacts>) => Promise<void>,
  initialSessionPatch?: Parameters<typeof createFixture>[2],
) {
  state ??= await createOpenClawTestState({ scenario: "minimal" });
  state.applyEnv();
  const work = new AsyncWorkScope();
  let fixture: Fixture | undefined;
  try {
    await work.track(async () => {
      fixture = await createFixture("operator.read", false, {
        worktree: worktree("facts-worktree"),
        label: "Review the change",
        lifecycleRevision: "current-generation",
        status: "done",
        lastActivityAt: 1,
        observerDigest: { ...observerDigest, sessionKey, updatedAt: 10 },
        ...initialSessionPatch,
      });
      const methodRegistry = createRequestGatewayMethodRegistry();
      fixture.context.getGatewayMethodRegistry = () => methodRegistry;
      try {
        await run(fixture, bindFacts(fixture));
      } finally {
        await fixture.close();
      }
    });
  } finally {
    try {
      await work.drain();
    } finally {
      await fixture?.removeSessions();
    }
  }
}

function bindFacts(fixture: Fixture) {
  function inScope<T>(run: () => T, client: Fixture["client"] | undefined) {
    return withPluginRuntimeGatewayRequestScope(
      {
        context: fixture.context,
        client,
        isWebchatConnect: () => false,
        pluginId: "workboard",
        pluginOrigin: "bundled",
      },
      run,
    );
  }
  function consume<T>(
    run: (snapshot: RuntimeSessionFactsSelectionResult) => Promise<T>,
    client = fixture.client,
    selection: RuntimeSessionFactsSelection = { archived: false, sortBy: "activity" },
  ) {
    return inScope(() => runtime.gateway.withSessionFacts(selection, run), client);
  }
  return {
    inScope,
    consume,
    read: (sessionKeys: readonly string[] = [sessionKey], service = false) =>
      inScope(
        () => runtime.gateway.readSessionFacts({ sessionKeys }),
        service ? undefined : fixture.client,
      ),
    selected: (selection: RuntimeSessionFactsSelection = {}, client = fixture.client) =>
      consume(async (snapshot) => snapshot, client, {
        archived: false,
        sortBy: "activity",
        ...selection,
      }),
    getProjection: () => getSessionRowProjection(fixture.context)!,
    commitPreview: (content: string) =>
      persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId: fixture.sessionId },
        {
          config: fixture.cfg,
          messages: [{ message: { role: "assistant", content } }],
          touchSessionEntry: false,
          updateMode: "none",
        },
      ),
  };
}
const worktree = (id: string, branch = "change") => ({
  id,
  branch,
  repoRoot: "/synthetic/repository",
});
type PullRequest = Awaited<ReturnType<Fixture["load"]>>["pullRequests"][number];
function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 12,
    owner: "synthetic",
    repo: "project",
    branch: "change",
    state: "open",
    title: "",
    url: "",
    ...overrides,
  };
}

async function seedRemovedWorktree(fixture: Fixture, id: string, snapshotRef?: string) {
  const binding = worktree(id);
  await insertRegistryWorktree(
    process.env,
    makeWorktreeRecord(binding.repoRoot, id, {
      branch: binding.branch,
      ownerId: sessionKey,
      removedAt: 2,
      snapshotRef,
    }),
  );
  await fixture.seed(sessionKey, fixture.profile.id, { worktree: binding });
  fixture.load.mockResolvedValue({ pullRequests: [pullRequest()], rateLimited: false });
  return () => updateRegistryWorktree(process.env, id, { removedAt: undefined });
}

function holdForeground() {
  return { [Symbol.dispose]: retainSessionListForegroundWork() };
}

function fact(snapshot: RuntimeSessionFactsSelectionResult, key = sessionKey) {
  return snapshot.sessions.find((row) => row.key === key);
}

describe("trusted plugin selected session facts", () => {
  it("intersects exact membership, group, project, title and caller visibility before enrichment", () =>
    withFixture(async (fixture, { selected }) => {
      const fields = { category: "Mobile", projectId: "app", label: "iOS navigation" };
      const key = "agent:main:mobile";
      const privateKey = "agent:main:private-mobile";
      const otherKey = "agent:main:other-mobile";
      await fixture.seed(key, fixture.profile.id, fields);
      await fixture.seed(otherKey, fixture.profile.id, fields);
      await fixture.seed(privateKey, fixture.other.id, { ...fields, visibility: "draft" });
      const theme = {
        group: "Mobile",
        projectId: "app",
        titleContains: "ios",
        includePeople: true,
      };
      const shortlist = { ...theme, sessionKeys: [key, privateKey, sessionKey] };
      const keys = (snapshot: RuntimeSessionFactsSelectionResult) =>
        snapshot.sessions.map((row) => row.key);
      expect(keys(await selected(shortlist))).toEqual([key]);
      expect(keys(await selected({ ...theme, sessionKeys: [otherKey] }))).toEqual([otherKey]);
      expect(keys(await selected({ ...shortlist, group: "Web" }))).toEqual([]);
      expect(keys(await selected({ ...shortlist, projectId: "site" }))).toEqual([]);
      expect(keys(await selected({ ...shortlist, titleContains: "android" }))).toEqual([]);
      const empty = await selected({ ...theme, sessionKeys: [] });
      expect(empty.sessions).toEqual([]);
      expect(empty.people).toEqual([]);
      expect(keys(await selected(theme)).toSorted()).toEqual([key, otherKey].toSorted());
    }));

  it("intersects explicit keys with configured agents even for a trusted reader", () =>
    withFixture(async (fixture, { inScope }) => {
      const retired = "agent:retired:mobile";
      await fixture.seed(retired);
      setRuntimeConfigSnapshot({
        ...fixture.cfg,
        agents: { ownership: "explicit", entries: { main: {} } },
      });
      sessionChanges.emit({ all: true, scope: "stores" });
      const keys = (configuredAgentsOnly: boolean) =>
        inScope(
          () =>
            runtime.gateway.withSessionFacts(
              { sessionKeys: [retired, sessionKey], configuredAgentsOnly },
              async (snapshot) => snapshot.sessions.map((row) => row.key).toSorted(),
            ),
          undefined,
        );
      expect(await keys(false)).toEqual([retired, sessionKey].toSorted());
      expect(await keys(true)).toEqual([sessionKey]);
    }));

  it.each(["config-presentation", "secret registry"] as const)(
    "preserves exact and selected text and PR state after %s changes",
    (change) =>
      withFixture(async (fixture, { read, selected }) => {
        using _ = holdForeground();
        const plainKey = "agent:main:redaction-policy";
        const marker = "LANE517MASK";
        const prTitle = "Long synthetic PR title ".repeat(6);

        applyLoggingConfig(undefined);
        try {
          await fixture.seed(plainKey, fixture.profile.id, { label: marker });
          fixture.load.mockResolvedValue({
            pullRequests: [pullRequest({ title: prTitle })],
            rateLimited: false,
          });
          await fixture.subscriptions.replace(fixture.client.connId, [sessionKey]);
          await read([plainKey]);
          await selected();
          fixture.load.mockRejectedValue(new Error("Synthetic PR outage"));
          sessionChanges.emit({ agentId: "main", sessionKey });
          await selected();
          await fixture.subscriptions.pollNow();
          const stale = await selected();

          if (change === "config-presentation") {
            const cfg = { ...fixture.cfg, logging: { redactPatterns: [marker, prTitle] } };
            applyLoggingConfig(cfg.logging);
            setRuntimeConfigSnapshot(cfg);
          } else {
            registerSecretValueForRedaction(marker);
            registerSecretValueForRedaction(prTitle);
          }
          const exact = await read([plainKey]);
          const current = await selected();
          expect(exact.sessions[0]?.label).toBe(marker);
          expect(fact(current, plainKey)?.label).toBe(marker);
          expect(current.retryAt).toBe(stale.retryAt);
          expect(fact(current)).toMatchObject({
            pullRequestsUnavailable: true,
            pullRequestsStale: true,
          });
          expect(fact(current)?.pullRequests).toEqual([
            { number: 12, state: "open", title: prTitle.slice(0, 120) },
          ]);
        } finally {
          resetLogger();
          resetSecretRedactionRegistryForTest();
        }
      }),
  );

  it("retains unchanged facts while persistent rows and authority epochs change", () =>
    withFixture(async (fixture, { selected }) => {
      using _ = holdForeground();
      const sibling = "agent:main:unchanged-facts";
      await fixture.seed(sibling, fixture.profile.id, { label: "Unchanged", status: "done" });
      await fixture.subscriptions.replace(fixture.client.connId, [sessionKey]);

      const first = await selected();
      const unchanged = fact(first, sibling)!;
      expect(Object.isFrozen(unchanged)).toBe(true);
      expect(Reflect.set(unchanged.pullRequests, "0", { number: 99, state: "open" })).toBe(false);

      await fixture.seed(sessionKey, fixture.profile.id, {
        label: "Changed title",
        status: "failed",
      });
      const changed = await selected();
      expect(changed.revision).not.toBe(first.revision);
      expect(fact(changed)).toMatchObject({ label: "Changed title", run: "failed" });
      expect(fact(first)?.label).toBe("Review the change");

      let current = changed.scope;
      for (const publish of [
        () => emitUserProfilesChanged(),
        () => bumpGatewayAccessRevision(),
        () =>
          setRuntimeConfigSnapshot({
            ...fixture.cfg,
            messages: { ...fixture.cfg.messages, responsePrefix: "Updated" },
          }),
      ]) {
        publish();
        const next = await selected();
        expect(next.scope).not.toBe(current);
        current = next.scope;
      }
      await fixture.seed(sibling, fixture.profile.id, {
        label: "Archived",
        archivedAt: Date.now(),
      });
      expect((await selected()).sessions.some((row) => row.key === sibling)).toBe(false);
      const archived = await selected({ archived: "all" });
      expect(fact(archived, sibling)).toMatchObject({ label: "Archived", archived: true });
      const synthetic = {
        ...fixture.client,
        internal: { ...fixture.client.internal, syntheticClient: true as const },
      };
      expect((await selected({}, synthetic)).scope).toBeUndefined();
    }));

  it("retires a transient run first observed after facts preparation yields", ({ signal }) =>
    withFixture(async (fixture, { selected, getProjection }) => {
      using _ = holdForeground();
      const entered = createTestCheckpoint();
      const release = createDeferredCore();

      let registration: ReturnType<typeof registerRpcSourceForTest> | undefined;
      let releaseClaim: (() => void) | undefined;
      let reading: Promise<RuntimeSessionFactsSelectionResult> | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        await fixture.subscriptions.replace(fixture.client.connId, [sessionKey]);
        expect((await selected()).sessions[0]?.run).toBe("idle");
        const projection = getProjection();
        const prepare = projection.withPreparedExactRows.bind(projection);
        using preparation = vi.spyOn(projection, "withPreparedExactRows");
        preparation.mockImplementationOnce(async (queries, consume, options) => {
          entered.resolve();
          await release.promise;
          return prepare(queries, consume, options);
        });
        sessionChanges.emit({ agentId: "main", sessionKey, scope: "runtime" });
        reading = selected();
        await entered.waitBefore(
          reading,
          "Selection completed before facts preparation yielded",
          signal,
        );
        const publications = vi.fn();
        unsubscribe = sessionChanges.subscribe(publications);
        const target = captureRpcTargetForTest({
          sessionKey,
          sessionId: fixture.sessionId,
          agentId: "main",
        });
        registration = withPluginRuntimeGatewayContextResolver(
          fixture.context.resolveGatewayContext,
          () =>
            registerRpcSourceForTest({
              storeScope: target.storeScope,
              runId: "selected-run-during-preparation",
              sessionId: fixture.sessionId,
              sessionKey,
              agentId: "main",
              kind: "agent",
            }),
        );
        const source = registration.entry;
        releaseClaim = await withPluginRuntimeGatewayContextResolver(
          fixture.context.resolveGatewayContext,
          () => claimRpcSourceForTest(source),
        );
        release.resolve();
        const active = await withinTest(reading, signal);
        expect(active.sessions[0]?.run).toBe("active");
        releaseClaim();
        releaseClaim = undefined;
        registration.cleanup();
        registration = undefined;
        expect(publications).not.toHaveBeenCalled();
        const idle = await selected();
        expect(idle.sessions[0]?.run).toBe("idle");
        expect(idle.revision).not.toBe(active.revision);
        expect(await selected()).toBe(idle);
      } finally {
        release.resolve();
        await reading?.catch(() => {});
        unsubscribe?.();
        releaseClaim?.();
        registration?.cleanup();
      }
    }));

  it("retains admitted grants but refuses the next disclosure after a grant change", () =>
    withFixture(async (fixture, { consume }) => {
      await consume(async () => "prepared snapshot");
      const pending = consume(async () => {
        await fixture.changeReader("grant");
        return "private cached snapshot";
      });
      await expect(pending).resolves.toBe("private cached snapshot");
      await expect(consume(async () => "new disclosure")).rejects.toThrow();
    }));

  it("retains canonical identity when an archived harness read fails during exact enrichment", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (isolated) => {
      isolated.applyEnv();
      const fixture = await createFixture("operator.read");
      fixture.context.getGatewayMethodRegistry = () => createRequestGatewayMethodRegistry();
      const { selected } = bindFacts(fixture);
      using _ = holdForeground();
      const key = "agent:main:harness:selected-facts:target";
      const previous = captureActivePluginRegistrySnapshot();
      let fail = false;
      let failedReads = 0;
      setActivePluginRegistry(
        harnessRegistry("selected-facts", {
          resolveSessionRuntimeOwnershipAsync: async (params) => {
            params.assertCurrent();
            if (fail && params.sessionKey === key) {
              failedReads++;
              throw new Error("Synthetic selected-facts ownership outage");
            }
            return {
              model: "native",
              auth: "native",
              modelRef: { provider: "openai", model: "gpt-5.5" },
            };
          },
        }),
      );
      try {
        const owned = {
          agentHarnessId: "selected-facts",
          modelSelectionLocked: true,
          label: "Retained native row",
        };
        await fixture.seed(key, fixture.profile.id, owned);
        const first = fact(await selected({ sessionKeys: [key], archived: "all" }), key);
        expect(first).toMatchObject({ key, label: owned.label });
        const sessionId = first?.sessionId;
        expect(sessionId).toEqual(expect.any(String));
        await fixture.seed(key, fixture.profile.id, { ...owned, archivedAt: Date.now() });
        sessionChanges.emit({ all: true, scope: "catalog", factsInvalidated: true });
        // A public non-archived selection prepares the catalog without enriching this row.
        expect(fact(await selected({ archived: false }), key)).toBeUndefined();
        // The real reader is armed only after canonical selection preparation.
        // If selection runs it again, this call rejects instead of fabricating a fallback.
        fail = true;
        const failed = await selected({ sessionKeys: [key], archived: "all" });
        expect(failedReads).toBeGreaterThan(0);
        expect(fact(failed, key)).toMatchObject({
          key,
          sessionId,
          label: owned.label,
          unavailable: "Error: Synthetic selected-facts ownership outage",
        });
        expect(failed.missingSessionKeys).toBeUndefined();
        fail = false;
        const recovered = await selected({ sessionKeys: [key], archived: "all" });
        expect(fact(recovered, key)).toMatchObject({ key, sessionId });
        expect(fact(recovered, key)?.unavailable).toBeUndefined();
      } finally {
        fail = false;
        restoreActivePluginRegistrySnapshot(previous);
        await fixture.close();
      }
    }));

  it("distinguishes failed facts acquisition from an omitted current identity", () =>
    withFixture(
      async (fixture, { selected, getProjection }) => {
        await selected();
        const projection = getProjection();
        using acquisition = vi.spyOn(projection, "withPreparedExactRows");
        using describeRow = vi.spyOn(projection, "describe");
        sessionChanges.emit({ agentId: "main", sessionKey, scope: "runtime" });
        acquisition.mockRejectedValueOnce(
          new Error("Synthetic facts read failed: API_TOKEN = computeToken()"),
        );
        const failed = await selected();
        expect(failed.sessions).toMatchObject([
          {
            key: sessionKey,
            sessionId: fixture.sessionId,
            label: "Review the incident",
            unavailable: "Error: Synthetic facts read failed: API_TOKEN = computeToken()",
          },
        ]);
        expect(failed.missingSessionKeys).toBeUndefined();
        describeRow.mockReturnValueOnce(undefined);
        const missing = await selected();
        expect(missing.sessions).toEqual([]);
        expect(missing.missingSessionKeys).toEqual([sessionKey]);
        expect(missing.revision).not.toBe(failed.revision);
        const recovered = await selected();
        expect(recovered.sessions).toMatchObject([
          { key: sessionKey, sessionId: fixture.sessionId },
        ]);
        expect(recovered.missingSessionKeys).toBeUndefined();
        expect(recovered.sessions[0]?.unavailable).toBeUndefined();
      },
      { label: undefined, displayName: "Review the incident" },
    ));

  it("expires cached people at the inclusive activity boundary", () =>
    withFixture(async (fixture, { selected }) => {
      const initial = Date.now();
      let now = initial;
      using clock = vi.spyOn(Date, "now");
      clock.mockImplementation(() => now);
      using _ = holdForeground();
      const otherKey = "agent:main:activity-person";
      await fixture.seed(sessionKey, fixture.profile.id, { lastActivityAt: initial - 60_000 });
      await fixture.seed(otherKey, fixture.other.id, { lastActivityAt: initial });
      const activeSelection = () =>
        selected({ activeMinutes: 1, involvingProfileId: fixture.other.id, includePeople: true });
      const people = (value: RuntimeSessionFactsSelectionResult) =>
        value.people?.map((person) => person.identity.id).toSorted();
      const boundary = await activeSelection();
      expect(boundary.sessions.map((row) => row.key)).toEqual([otherKey]);
      expect(people(boundary)).toEqual([fixture.profile.id, fixture.other.id].toSorted());
      expect(boundary.activityExpiresAt).toBe(initial);
      expect(people(await activeSelection())).toEqual(people(boundary));
      now = initial + 1;
      const expired = await activeSelection();
      expect(expired.sessions.map((row) => row.key)).toEqual([otherKey]);
      expect(people(expired)).toEqual([fixture.other.id]);
      expect(expired.activityExpiresAt).toBe(initial + 60_000);
      now = initial + 60_001;
      const empty = await activeSelection();
      expect(empty).toMatchObject({ sessions: [], people: [] });
    }));

  it("backs off unavailable selected PR facts and retains confirmed state only within its lifecycle", () =>
    withFixture(async (fixture, { selected }) => {
      let now = Date.now();
      using clock = vi.spyOn(Date, "now");
      clock.mockImplementation(() => now);
      using _ = holdForeground();
      fixture.load.mockResolvedValue({ pullRequests: [pullRequest()], rateLimited: false });

      await selected();
      await fixture.subscriptions.pollNow();
      const ready = await selected();
      expect(fact(ready)?.pullRequests).toEqual([{ number: 12, state: "open" }]);
      fixture.load.mockRejectedValue(new Error("Synthetic PR outage"));
      sessionChanges.emit({ agentId: "main", sessionKey });
      const unavailable = await selected();
      await fixture.subscriptions.pollNow();
      expect(fact(unavailable)).toMatchObject({
        pullRequestsStale: true,
        pullRequestsUnavailable: true,
        pullRequests: [{ number: 12, state: "open" }],
      });
      expect(unavailable.retryAt).toBe(now + 60_000);
      const attempts = fixture.load.mock.calls.length;
      await selected();
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(attempts);
      now += 60_000;
      const retried = await selected();
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(attempts + 1);
      expect(retried.retryAt).toBe(now + 120_000);
      await fixture.seed(sessionKey, fixture.profile.id, { label: "Changed stored metadata" });
      await selected();
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(attempts + 2);
      await fixture.seed(sessionKey, fixture.profile.id, {
        lifecycleRevision: "replacement-generation",
        worktree: worktree("replacement-worktree"),
      });
      const replaced = fact(await selected())!;
      expect(replaced.pullRequestsStale).toBeUndefined();
      expect(replaced.pullRequests).toEqual([]);
    }));

  it("retains prepared PR snapshots across unrelated run, catalog, and transcript events", () =>
    withFixture(async (fixture, { selected }) => {
      using _ = holdForeground();
      fixture.load.mockResolvedValue({ pullRequests: [pullRequest()], rateLimited: false });

      await selected();
      await fixture.subscriptions.pollNow();
      const ready = await selected();
      expect(fact(ready)).toMatchObject({ pullRequests: [{ number: 12, state: "open" }] });
      expect(fact(ready)?.pullRequestsUnavailable).toBeUndefined();
      expect(fact(ready)?.pullRequestsStale).toBeUndefined();
      const loads = fixture.load.mock.calls.length;

      for (const change of [
        { all: true as const, scope: "agent-runs" },
        { all: true as const, scope: "subagent-runs" },
        { all: true as const, scope: "worker-placements" },
        { all: true as const, scope: "catalog" },
        { all: true as const, scope: "profiles" },
        { sessionKey, agentId: "main", scope: "transcript" as const },
        { sessionKey, agentId: "main", factsInvalidated: "category" as const },
      ]) {
        sessionChanges.emit(change);
      }

      const after = await selected();
      expect(fact(after)).toMatchObject({ pullRequests: [{ number: 12, state: "open" }] });
      expect(fact(after)?.pullRequestsUnavailable).toBeUndefined();
      expect(fact(after)?.pullRequestsStale).toBeUndefined();
      expect(fixture.load).toHaveBeenCalledTimes(loads);
    }));

  it("leaves an unavailable local checkout idle after recovery finds no source", () =>
    withFixture(async (fixture, { read, selected, getProjection }) => {
      const projection = getProjection();
      await projection.ensureMaterialized();
      const describeSession = () => projection.describe({ key: sessionKey, agentId: "main" })!;
      await projection.recoverMissingWorktree(describeSession(), () => {});
      await projection.ensureMaterialized();
      expect(describeSession().materialized.row.worktreeState).toBe("unavailable");

      const unavailable = await selected();
      expect(fact(unavailable)?.pullRequestsUnavailable).toBe(true);
      expect(unavailable.retryAt).toBeUndefined();
      expect((await read()).sessions[0]?.pullRequestsUnavailable).toBe(true);
      await fixture.subscriptions.pollNow();
      expect(fixture.load).not.toHaveBeenCalled();
    }));

  it("starts a selected PR read after a removed worktree returns", () =>
    withFixture(async (fixture, { selected }) => {
      const restore = await seedRemovedWorktree(fixture, "fresh-pr-facts");

      const unavailable = await selected();
      expect(fact(unavailable)?.pullRequestsUnavailable).toBe(true);
      expect(unavailable.retryAt).toBeUndefined();
      await fixture.subscriptions.pollNow();
      expect(fixture.load).not.toHaveBeenCalled();

      await restore();
      await selected();
      await fixture.subscriptions.pollNow();
      expect(fact(await selected())?.pullRequests).toEqual([{ number: 12, state: "open" }]);
      expect(fixture.load).toHaveBeenCalledTimes(1);
    }));

  it("retries budget-deferred cold PR loads promptly without failure backoff", () =>
    withFixture(async (fixture, { selected }) => {
      let now = Date.now();
      using clock = vi.spyOn(Date, "now");
      clock.mockImplementation(() => now);
      using _ = holdForeground();
      const extraKeys = Array.from({ length: 9 }, (unused, index) => {
        void unused;
        return `agent:main:wave-${index}`;
      });
      for (const key of extraKeys) {
        await fixture.seed(key, fixture.profile.id, { worktree: worktree(key) });
      }
      fixture.load.mockResolvedValue({ pullRequests: [pullRequest()], rateLimited: false });

      const first = await selected();
      expect(first.retryAt).toBe(now + 2_000);
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(8);

      const beforeDue = await selected();
      expect(beforeDue.sessions.filter((row) => row.pullRequestsUnavailable)).toHaveLength(2);
      expect(beforeDue.retryAt).toBe(now + 2_000);

      now += 2_000;
      await selected();
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(10);

      const drained = await selected();
      expect(drained.retryAt).toBeUndefined();
      expect(drained.sessions.every((row) => !row.pullRequestsUnavailable)).toBe(true);
    }));
});

describe("trusted plugin session facts", () => {
  it("confirms only durable, routable misses and only for an unrestricted reader", () =>
    withFixture(async (fixture, { inScope, read }) => {
      const overlength = `agent:main:${"x".repeat(600)}`;
      const missing = "agent:main:absent-reference";
      const foreign = "agent:main:shared-reference";
      const retired = "agent:retired:reference";
      await fixture.seed(retired, fixture.other.id, { visibility: "shared" });
      const draft = "agent:main:private-reference";
      await fixture.seed(foreign, fixture.other.id, { visibility: "shared" });
      await fixture.seed(draft, fixture.other.id, { visibility: "draft" });
      const cfg = structuredClone(fixture.cfg);
      cfg.agents = { ownership: "explicit", entries: { main: {} } };
      cfg.gateway!.roles!.definitions!.reader!.sessions = { others: "none" };
      setRuntimeConfigSnapshot(cfg);
      const confirm = () =>
        runtime.gateway.readSessionFacts({
          sessionKeys: [overlength, missing, "agent:", foreign, draft, retired],
          confirmAbsence: true,
        });
      expect(await inScope(confirm, fixture.client)).toEqual({ sessions: [] });
      const unrestricted = await inScope(confirm, undefined);
      expect(unrestricted.sessions.map(({ key }) => key)).toEqual([foreign, retired]);
      expect(unrestricted.confirmedAbsentSessionKeys?.toSorted()).toEqual(
        [overlength, missing].toSorted(),
      );
      await expect(read([overlength], true)).rejects.toThrow("at most 512 characters");
    }));

  it("does not confirm absence for a seeded session behind transient database admission", () =>
    withFixture(async (_fixture, { inScope }) => {
      const read = () =>
        inScope(
          () =>
            runtime.gateway.readSessionFacts({ sessionKeys: [sessionKey], confirmAbsence: true }),
          undefined,
        );
      const pending = admission.createAgentDatabaseInspectionRefusal({
        agentId: "main",
        paths: [],
        reason: "Synthetic pending inspection",
        pending: true,
      });
      using write = vi.spyOn(admission, "readAgentDatabaseAdmissionRefusal");
      using readAdmission = vi.spyOn(admission, "readAgentDatabaseReadAdmissionRefusal");
      write.mockReturnValue(pending);
      expect((await read()).sessions.map(({ key }) => key)).toEqual([sessionKey]);
      readAdmission.mockReturnValue(pending);
      expect(await read()).toEqual({ sessions: [] });
      readAdmission.mockReturnValue(undefined);
      expect((await read()).sessions.map(({ key }) => key)).toEqual([sessionKey]);
    }));

  it("subscribes to narrow keyed invalidations until unsubscribed", () => {
    const listener = vi.fn();
    const unsubscribe = runtime.gateway.subscribeSessionChanges(listener);
    using _ = { [Symbol.dispose]: unsubscribe };
    const category = { kind: "category" as const, sessionId: "session-category", category: "work" };
    sessionChanges.emit({
      agentId: "main",
      sessionKey,
      storePath: "/synthetic/private/store",
      facts: { kind: "removed" },
      factsInvalidated: "category",
    });
    sessionChanges.emit({ sessionKey, facts: category });
    sessionChanges.emit({ sessionKey, facts: category, factsInvalidated: true });
    sessionChanges.emit({ sessionKey, factsInvalidated: true });
    sessionChanges.emit({ agentId: "main", sessionKey });
    sessionChanges.emit({ all: true, scope: "stores", factsInvalidated: true });
    expect(listener.mock.calls).toEqual([
      [{ agentId: "main", sessionKey, factsInvalidated: "category" }],
      [{ agentId: "main", sessionKey, factsInvalidated: "category" }],
      [{ agentId: "main", sessionKey, factsInvalidated: "true" }],
      [{ agentId: "main", sessionKey, factsInvalidated: "true" }],
      [{ agentId: "main", sessionKey }],
    ]);
    unsubscribe();
    sessionChanges.emit({ agentId: "main", sessionKey });
    expect(listener).toHaveBeenCalledTimes(5);
  });

  it("lists shared sessions as a trusted service while retaining a scoped client's visibility", () =>
    withFixture(async (fixture, { inScope }) => {
      const foreignKey = "agent:main:foreign-shared";
      const incognitoKey = "agent:main:dashboard:incognito-service-roster";
      await fixture.seed(foreignKey, fixture.other.id, { visibility: "shared" });
      await fixture.seed(incognitoKey, fixture.profile.id, { incognito: true });
      const cfg = structuredClone(fixture.cfg);
      cfg.gateway!.roles!.definitions.reader!.sessions = { others: "none" };
      setRuntimeConfigSnapshot(cfg);
      const list = (client?: Fixture["client"]) =>
        inScope(
          () =>
            runtime.gateway.request<{ sessions: Array<{ key: string }> }>(
              "sessions.list",
              {
                configuredAgentsOnly: true,
                includeGlobal: false,
                includeUnknown: false,
                archived: false,
              },
              { scopes: ["operator.read"] },
            ),
          client,
        );
      expect((await list()).sessions.map(({ key }) => key).toSorted()).toEqual(
        [sessionKey, foreignKey].toSorted(),
      );
      expect((await list(fixture.client)).sessions.map(({ key }) => key)).toEqual([sessionKey]);
    }));

  it("projects identity, registry-backed liveness, trajectory and canonical PR states", () =>
    withFixture(async (fixture, { read }) => {
      const privateKey = "agent:main:private-change";
      const queuedKey = "agent:main:queued-change";
      await fixture.seed(privateKey, fixture.other.id, { visibility: "draft" });
      await fixture.seed(queuedKey, fixture.profile.id, {
        worktree: worktree("queued-worktree", "queued"),
        status: "failed",
        lastRunError: "Old failure",
      });
      const runId = "session-facts-queued-run";
      registerAgentRunContext(runId, {
        agentId: "main",
        sessionKey: queuedKey,
        projectSessionActive: true,
      });
      const releaseWait = registerAgentRunCapacityWait(runId, getAgentRunLifecycleGeneration());
      onTestFinished(() => {
        releaseWait?.();
        clearAgentRunContext(runId);
      });
      const pr = {
        number: 27,
        title: "Change",
        state: "merged" as const,
        url: "https://github.com/synthetic/project/pull/27",
      };
      fixture.load.mockImplementation(async ({ sessionKey: key }) => ({
        pullRequests: key === sessionKey ? [pullRequest(pr)] : [],
        rateLimited: false,
      }));
      await fixture.subscriptions.replace(fixture.client.connId, [sessionKey, queuedKey]);
      const result = await read([
        sessionKey,
        sessionKey,
        privateKey,
        queuedKey,
        "agent:main:absent",
      ]);
      expect(result).toMatchObject({
        sessions: [
          {
            key: sessionKey,
            sessionId: fixture.sessionId,
            lifecycleRevision: "current-generation",
            agentId: "main",
            label: "Review the change",
            run: "idle",
            observerDigest,
            pullRequests: [pr],
            archived: false,
            lastActivityAt: 1,
          },
          { key: queuedKey, run: "active", pullRequests: [] },
        ],
      });
      releaseWait?.();
      expect((await read([queuedKey])).sessions[0]?.run).toBe("active");
      clearAgentRunContext(runId);
      expect((await read([queuedKey])).sessions[0]?.run).toBe("failed");
      const listener = vi.fn();
      const unsubscribe = runtime.gateway.subscribeSessionChanges(listener);
      using _ = { [Symbol.dispose]: unsubscribe };
      fixture.load.mockResolvedValue({ pullRequests: [], rateLimited: false });
      await fixture.subscriptions.pollNow();
      expect((await read()).sessions[0]?.pullRequests).toEqual([]);
      expect(listener).toHaveBeenCalledWith({ agentId: "main", sessionKey });
      listener.mockClear();
      sessionChanges.emit({ all: true, scope: "stores" });
      expect(listener).toHaveBeenCalledWith({ agentId: "main", sessionKey });
      expect(listener).toHaveBeenCalledWith({ agentId: "main", sessionKey: queuedKey });
    }));

  it("reserves the PR read budget for available worktrees and resumes after restore", () =>
    withFixture(async (fixture, { read }) => {
      const restore = await seedRemovedWorktree(
        fixture,
        "removed-pr-facts",
        "refs/openclaw/snapshots/removed-pr-facts",
      );
      const keys = Array.from({ length: 8 }, (_, index) => `agent:main:available-${index}`);
      for (const key of keys) {
        await fixture.seed(key, fixture.profile.id, { worktree: worktree(key) });
      }

      await read([sessionKey, ...keys]);
      await fixture.subscriptions.pollNow();
      expect(fixture.load.mock.calls.map(([params]) => params.sessionKey).toSorted()).toEqual(keys);
      const unavailable = await read();
      expect(unavailable.sessions[0]).toMatchObject({
        pullRequests: [],
        pullRequestsUnavailable: true,
      });
      await fixture.subscriptions.pollNow();
      expect(fixture.load).toHaveBeenCalledTimes(8);

      await restore();
      await read();
      await fixture.subscriptions.pollNow();
      expect((await read()).sessions[0]?.pullRequests).toEqual([{ number: 12, state: "open" }]);
      expect(fixture.load).toHaveBeenCalledTimes(9);
    }));

  it("bounds batches and distinguishes unavailable PRs from known-empty state", () =>
    withFixture(async (fixture, { read }) => {
      const oversized = Array.from({ length: 41 }, () => sessionKey);
      await expect(read(oversized)).rejects.toThrow("at most 40");
      await expect(read([" "])).rejects.toThrow("nonempty");
      fixture.load.mockRejectedValueOnce(new Error("Synthetic PR outage"));
      expect(await read()).toMatchObject({
        sessions: [{ key: sessionKey, pullRequests: [], pullRequestsUnavailable: true }],
        warnings: ["Pull-request state is unavailable for some sessions."],
      });
      await fixture.subscriptions.pollNow();
      expect((await read()).sessions[0]?.pullRequestsUnavailable).toBe(true);
      await fixture.subscriptions.pollNow();
      expect((await read()).warnings).toBeUndefined();
      expect(fixture.load).toHaveBeenCalledTimes(2);
    }));

  it.each([false, true])(
    "bounds fresh PR loads and reuses the owner cache (initial rate limit: %s)",
    (rateLimited) =>
      withFixture(async (fixture, { read }) => {
        const keys = Array.from({ length: 10 }, (_, index) => `agent:main:pr-facts-${index}`);
        const plainKey = "agent:main:no-pr-target";
        await fixture.seed(plainKey);
        for (const key of keys) {
          await fixture.seed(key, fixture.profile.id, { worktree: worktree(key) });
        }
        const pr = pullRequest({
          number: 42,
          url: "https://github.com/synthetic/project/pull/42",
          title: `Authorization: Bearer synthetic-secret-value ${"x".repeat(160)}`,
        });
        fixture.load.mockResolvedValue({
          pullRequests: [pr, { ...pr, number: 43, title: "", url: "" }],
          rateLimited,
        });
        const first = await read([plainKey, ...keys]);
        expect(first.sessions[0]).toMatchObject({ key: plainKey, pullRequests: [] });
        expect(first.sessions[0]?.pullRequestsUnavailable).toBeUndefined();
        expect(first.sessions.slice(1).every((facts) => facts.pullRequestsUnavailable)).toBe(true);
        await fixture.subscriptions.pollNow();
        fixture.load.mockResolvedValue({ pullRequests: [], rateLimited: false });
        const next = await read(keys);
        const firstPr = next.sessions[0]!.pullRequests[0];
        expect(firstPr).toMatchObject({ number: 42, state: "open", url: pr.url });
        expect(firstPr?.title?.length).toBeLessThanOrEqual(120);
        expect(firstPr?.title).toContain("synthetic-secret-value");
        expect(next.sessions[0]!.pullRequests[1]).toEqual({ number: 43, state: "open" });
        expect(next.sessions[0]?.pullRequestsRateLimited).toBe(rateLimited || undefined);
        expect(
          next.sessions
            .slice(0, 8)
            .every((facts) => Boolean(facts.pullRequestsUnavailable) === rateLimited),
        ).toBe(true);
        expect(next.sessions.slice(8).every((facts) => facts.pullRequestsUnavailable)).toBe(true);
        await fixture.subscriptions.pollNow();
        const loaded = await read(keys);
        expect(loaded.sessions.slice(8).every((facts) => !facts.pullRequestsUnavailable)).toBe(
          true,
        );
        await fixture.subscriptions.pollNow();
        const recovered = await read(keys);
        expect(recovered.warnings).toBeUndefined();
        for (const row of recovered.sessions) {
          expect(row.pullRequestsUnavailable).toBeUndefined();
          expect(row.pullRequestsRateLimited).toBeUndefined();
        }
      }),
  );

  it("refreshes selected and service previews without backfill while membership is pending", () =>
    withFixture(async (fixture, { read, selected, getProjection, commitPreview }) => {
      using _ = holdForeground();
      const foreignDraft = "agent:main:foreign-draft";
      await fixture.seed(foreignDraft, fixture.other.id, { visibility: "draft" });
      const projection = getProjection();
      await projection.ensureMaterialized();
      const before = await selected();
      expect(before.sessions[0]?.lastMessagePreview).toBeUndefined();
      using backfill = vi.spyOn(transcriptBackfill, "backfillSessionRowTranscriptFields");
      const expected = "May I merge this change?";
      await commitPreview(expected);
      const after = await selected();
      expect(after.sessions[0]?.lastMessagePreview).toBe(expected);
      expect(after.revision).not.toBe(before.revision);
      expect(before.sessions[0]?.lastMessagePreview).toBeUndefined();
      sessionChanges.emit({ agentId: "main", sessionKey, factsInvalidated: "category" });
      expect(projection.needsMembershipPreparation()).toBe(true);
      expect(projection.sharingTargetState({ key: sessionKey, agentId: "main" }).status).toBe(
        "pending",
      );
      const result = await read([sessionKey, foreignDraft], true);
      expect(result.sessions).toMatchObject([{ key: sessionKey, sessionId: fixture.sessionId }]);
      expect(result.sessions[0]?.lastMessagePreview).toBe(expected);
      expect(backfill).not.toHaveBeenCalled();
    }));

  it("projects Markdown previews to bounded plain text before exposing session facts", () =>
    withFixture(async (fixture, { read, getProjection }) => {
      using _ = holdForeground();
      const projection = getProjection();
      await projection.ensureMaterialized();
      const row = projection.describe({ key: sessionKey, agentId: "main" })!;
      for (const [preview, expected] of [
        [
          "Merged [#42](https://github.com/synthetic/project/pull/42) into `main`.\n\n**Cleanup finished.**\n1. Checked <b>links</b>.\n2. Ran   tests.\n<script>hidden()</script>",
          "Merged #42 into main. Cleanup finished. 1. Checked links. 2. Ran tests.",
        ],
        [
          `[Ready](https://example.test/${"a".repeat(450)}) **${"x".repeat(450)}**`,
          `Ready ${"x".repeat(394)}`,
        ],
      ]) {
        const { cfg, rowContext } = projection.state;
        publishTranscriptFields(row, { lastMessagePreview: preview }, cfg, rowContext);
        expect((await read()).sessions[0]?.lastMessagePreview).toBe(expected);
      }
    }));

  it("publishes background PR facts without replacing retained database facts", ({ signal }) =>
    withFixture(async (fixture, { read, getProjection }) => {
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const published = createDeferredCore();
      let unsubscribe: (() => void) | undefined;
      fixture.load.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { pullRequests: [], rateLimited: false };
      });
      try {
        const result = await withinTest(read(), signal);
        expect(result.sessions).toMatchObject([{ key: sessionKey, pullRequestsUnavailable: true }]);
        await withinTest(entered.promise, signal);
        expect((await read()).sessions[0]?.pullRequestsUnavailable).toBe(true);
        expect(fixture.load).toHaveBeenCalledTimes(1);
        const projection = getProjection();
        const query = { key: sessionKey, agentId: "main" };
        const before = projection.capture(query)!;
        const revision = before.databaseFactsRevision;
        const retainedFacts = before.retainedDatabaseFacts;
        expect(retainedFacts).toBeDefined();
        unsubscribe = runtime.gateway.subscribeSessionChanges((change) => {
          if (change.sessionKey === sessionKey) {
            published.resolve();
          }
        });
        release.resolve();
        await withinTest(published.promise, signal);
        const ready = await read();
        expect(projection.capture(query)?.databaseFactsRevision).toBe(revision);
        expect(projection.capture(query)?.retainedDatabaseFacts).toBe(retainedFacts);
        expect(ready.sessions[0]?.pullRequestsUnavailable).toBeUndefined();
        expect(fixture.load).toHaveBeenCalledTimes(1);
        fixture.access.abort(new Error("Synthetic caller grant retired"));
        await expect(read()).rejects.toThrow();
      } finally {
        release.resolve();
        unsubscribe?.();
      }
    }));
});

it("filters exact and retained invited facts with current membership after preparation", () =>
  withFixture(async (fixture, { read, selected, getProjection }) => {
    const original = sharingRead.prepareProjectedSessionSharing;
    const policy = vi
      .spyOn(sharingRead, "prepareProjectedSessionSharing")
      .mockImplementation((params) => ({
        ...original(params),
        ...sharingRead.prepareSessionSharing(params, {
          aliases: new Set([params.client?.authenticatedUserProfile?.profileId ?? ""]),
          sessionCap: "invited",
          isMember: params.isMember,
        }),
      }));
    onTestFinished(() => policy.mockRestore());
    const invited = "agent:main:invited-facts";
    const hidden = "agent:main:nonmember-facts";
    for (const key of [invited, hidden]) {
      await fixture.seed(key, "different-owner", {
        label: "Protected facts",
        visibility: "shared",
      });
    }
    const scope = { agentId: "main", sessionKey: invited };
    addSessionMember(scope, { identityId: fixture.profile.id, addedBy: "different-owner" });
    const keys = [invited, hidden];
    expect((await read(keys)).sessions.map((row) => row.key)).toEqual([invited]);
    expect(
      (await selected()).sessions.filter((row) => keys.includes(row.key)).map((row) => row.key),
    ).toEqual([invited]);
    const projection = getProjection();
    const prepare = projection.withPreparedExactRows.bind(projection);
    let revoke = true;
    const preparation = vi
      .spyOn(projection, "withPreparedExactRows")
      .mockImplementation((queries, consume, options) =>
        prepare(
          (config) => {
            const targets = queries(config);
            if (revoke) {
              revoke = false;
              removeSessionMember(scope, fixture.profile.id);
            }
            return targets;
          },
          consume,
          options,
        ),
      );
    onTestFinished(() => preparation.mockRestore());
    expect((await read(keys)).sessions).toEqual([]);
    expect((await selected()).sessions.filter((row) => keys.includes(row.key))).toEqual([]);
  }));
