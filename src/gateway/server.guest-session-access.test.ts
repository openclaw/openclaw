import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint, createEnteredGate } from "../agents/entered-gate.test-support.js";
import { loadPublishedPreparedModelCatalog } from "../agents/prepared-model-catalog.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { getSessionRowSelectionMetrics } from "../infra/gateway-work-metrics.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { waitForGatewayRootWorkIdle } from "../process/gateway-work-admission.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { getGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { initializeRepository } from "./server-methods/projects.test-support.js";
import * as listFilters from "./session-list-filters.js";
import { requireSessionRowProjection } from "./session-row-projection-access.js";
import * as sharing from "./session-sharing-preparation.js";
import { writeResidentEntries } from "./session-utils.perf.test-support.js";
import type { SessionsListResult } from "./session-utils.types.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";
import * as placement from "./worker-environments/session-placement-lifecycle.js";

it("refreshes warmed activity lists on sharing commits without rebuilding the roster", async ({
  signal,
}) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const { sender, invited, carol, dave, events } = fixture;
    const { key } = await sender.request<{ key: string }>(
      "sessions.create",
      { agentId: "main", visibility: "shared" },
      { signal },
    );
    const rosterSize = 256;
    writeResidentEntries(
      Object.fromEntries(
        Array.from({ length: rosterSize }, (_, index) => [
          `agent:main:sharing-roster-${index}`,
          { sessionId: `sharing-roster-${index}`, updatedAt: index + 1 },
        ]),
      ),
    );
    let second = await fixture.connectMember("dave", "sharing-second");
    const list = async (client: typeof invited, group?: string) => {
      const result = await client.request<SessionsListResult>(
        "sessions.list",
        { agentId: "main", limit: 10, includeAgentActivity: true, ...(group ? { group } : {}) },
        { signal },
      );
      return result.sessions.some((row) => row.key === key);
    };
    const visible = (group?: string) =>
      Promise.all([sender, invited, second].map((client) => list(client, group)));
    const member = (action: "add" | "remove", identityId: string) =>
      sender.request(`session.members.${action}`, { sessionKey: key, identityId }, { signal });
    const visibility = (value: "shared" | "draft") =>
      sender.request("session.visibility.set", { sessionKey: key, visibility: value }, { signal });
    const partitionMisses = () =>
      getSessionRowSelectionMetrics().partitions.reduce((sum, part) => sum + part.misses, 0);
    let resets = 0;
    using cleanup = new DisposableStack();
    cleanup.defer(
      sessionChanges.subscribe((change) => {
        if ("all" in change && change.scope === "sessions") {
          resets++;
        }
      }),
    );
    let visits = 0;
    const filter = listFilters.filterSessionEntries;
    cleanup.use(
      vi.spyOn(listFilters, "filterSessionEntries").mockImplementation((params) =>
        filter({
          ...params,
          *entries(archived) {
            for (const entry of params.entries(archived)) {
              visits++;
              yield entry;
            }
          },
        }),
      ),
    );
    await Promise.all(
      [sender, invited, second].map((client) =>
        client.request("sessions.subscribe", {}, { signal }),
      ),
    );
    await loadPublishedPreparedModelCatalog({ agentId: "main", refreshFullCatalog: "wait" });
    const runtime = getGatewayLifecycleRuntime();
    await requireSessionRowProjection(
      runtime && getGatewayContextResolver(runtime)?.(),
    ).ensureMaterialized();
    expect(await visible()).toEqual([true, false, false]);
    expect(await visible()).toEqual([true, false, false]);
    const warmMisses = partitionMisses();
    visits = 0;
    await member("add", carol.id);
    expect(await visible()).toEqual([true, true, false]);
    const grantMisses = partitionMisses() - warmMisses;
    const grantVisits = visits;
    await vi.waitFor(() => {
      const sharingEvents = events.invited.flatMap(({ event, payload }) =>
        event === "sessions.changed" ? [payload] : [],
      );
      expect(sharingEvents).toContainEqual({ reason: "sharing", ts: expect.any(Number) });
    });

    await member("add", dave.id);
    expect(await visible()).toEqual([true, true, true]);
    await visibility("draft");
    expect(await visible()).toEqual([true, false, false]);
    await visibility("shared");
    expect(await visible()).toEqual([true, true, true]);
    await member("remove", dave.id);
    expect(await visible()).toEqual([true, true, false]);
    await disconnectGatewayClient(second);
    second = await fixture.connectMember("dave", "sharing-second");
    expect(await visible()).toEqual([true, true, false]);
    await member("remove", carol.id);
    expect(await visible()).toEqual([true, false, false]);

    const setRoleAndReconnect = async (role: "creator" | "invited") => {
      await sender.request("users.setRole", { profileId: dave.id, role }, { signal });
      await disconnectGatewayClient(second);
      second = await fixture.connectMember("dave", "sharing-second");
    };
    await setRoleAndReconnect("creator");
    expect(await visible()).toEqual([true, false, true]);
    await setRoleAndReconnect("invited");
    expect(await visible()).toEqual([true, false, false]);

    await sender.request("sessions.patch", { key, category: "sharing-group" }, { signal });
    expect(await visible("sharing-group")).toEqual([true, false, false]);
    await member("add", carol.id);
    expect(await visible("sharing-group")).toEqual([true, true, false]);
    await member("remove", carol.id);
    expect(await visible("sharing-group")).toEqual([true, false, false]);

    expect({ resets, grantMisses, grantVisits }).toEqual({
      resets: 0,
      grantMisses: expect.any(Number),
      grantVisits: expect.any(Number),
    });
    expect(grantMisses).toBeLessThan(64);
    expect(grantVisits).toBeLessThan(rosterSize);
  });
});

it("filters real project, suggestion and metadata replies using current invited membership", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async ({ state, sender, invited, carol, providerRequests }) => {
      const { key } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", visibility: "shared" },
        { signal },
      );
      const repo = await initializeRepository(state.root, "invited-checkout");
      await patchSessionEntryCore({ agentId: "main", sessionKey: key }, () => ({
        spawnedCwd: repo,
      }));
      const { taskId } = await sender.request<{ taskId: string }>(
        "taskSuggestions.create",
        {
          agentId: "main",
          sessionKey: key,
          title: "Review checkout",
          tldr: "Review this checkout",
          prompt: "Review the change",
          cwd: repo,
        },
        { signal },
      );
      const membership = (method: "add" | "remove") =>
        sender.request(
          `session.members.${method}`,
          { sessionKey: key, agentId: "main", identityId: carol.id },
          { signal },
        );
      const projects = () =>
        invited.request<{
          observedProjects: { checkouts: { path: string }[] }[];
        }>("projects.list", { includeObserved: true }, { signal });
      const suggestions = () =>
        invited.request<{ suggestions: { id: string }[] }>(
          "taskSuggestions.list",
          { agentId: "main" },
          { signal },
        );
      const metadata = () =>
        invited.request<{ commands: unknown[] }>(
          "chat.metadata",
          { sessionKey: key, agentId: "main" },
          { signal },
        );
      const paths = (result: Awaited<ReturnType<typeof projects>>) =>
        result.observedProjects.flatMap((project) =>
          project.checkouts.map((checkout) => checkout.path),
        );

      expect(paths(await projects())).not.toContain(repo);
      expect((await suggestions()).suggestions).toEqual([]);
      await expect(metadata()).rejects.toThrow(/not found/i);
      await membership("add");
      await projects();
      await waitForGatewayRootWorkIdle({ signal });
      expect(paths(await projects())).toContain(repo);
      expect((await suggestions()).suggestions.map(({ id }) => id)).toContain(taskId);
      expect((await metadata()).commands).toBeInstanceOf(Array);

      const projectEntered = createTestCheckpoint();
      const suggestionEntered = createTestCheckpoint();
      const release = createDeferred();
      const resolveIdentities = managedWorktrees.resolveRepositoryIdentities.bind(managedWorktrees);
      using cleanup = new DisposableStack();
      cleanup.use(
        vi
          .spyOn(managedWorktrees, "resolveRepositoryIdentities")
          .mockImplementationOnce(async (...args) => {
            const result = await resolveIdentities(...args);
            projectEntered.resolve();
            await release.promise;
            return result;
          }),
      );
      const prepare = sharing.prepareSessionMutationFacts;
      cleanup.use(
        vi.spyOn(sharing, "prepareSessionMutationFacts").mockImplementationOnce(async (...args) => {
          const result = await prepare(...args);
          suggestionEntered.resolve();
          await release.promise;
          return result;
        }),
      );
      const projectRead = projects();
      const suggestionRead = suggestions();
      void projectRead.catch(() => {});
      void suggestionRead.catch(() => {});
      try {
        await withinTest(
          Promise.all([
            projectEntered.waitBefore(projectRead, "project reply skipped discovery"),
            suggestionEntered.waitBefore(
              suggestionRead,
              "suggestion reply skipped source preparation",
            ),
          ]),
          signal,
        );
        await membership("remove");
        release.resolve();
        expect(paths(await projectRead)).not.toContain(repo);
        expect((await suggestionRead).suggestions.map(({ id }) => id)).not.toContain(taskId);
      } finally {
        release.resolve();
        await Promise.allSettled([projectRead, suggestionRead]);
      }
      expect(paths(await projects())).not.toContain(repo);
      expect((await suggestions()).suggestions).toEqual([]);

      await membership("add");
      const sessionId = loadSessionEntry({ agentId: "main", sessionKey: key })!.sessionId;
      const metadataGate = createEnteredGate();
      const readPlacement = placement.readSessionWorkerPlacementAsync;
      let armed = true;
      cleanup.use(
        vi
          .spyOn(placement, "readSessionWorkerPlacementAsync")
          .mockImplementation(async (params) => {
            const result = await readPlacement(params);
            if (armed && params.sessionId === sessionId) {
              armed = false;
              await metadataGate.hold();
            }
            return result;
          }),
      );
      const pendingMetadata = metadata();
      void pendingMetadata.catch(() => {});
      try {
        await metadataGate.waitForEntry(
          pendingMetadata,
          "metadata reply skipped placement preparation",
          signal,
        );
        await membership("remove");
        metadataGate.release();
        await expect(pendingMetadata).rejects.toMatchObject({
          code: "INVALID_REQUEST",
          message: expect.stringMatching(/not found/i),
        });
      } finally {
        metadataGate.release();
        await Promise.allSettled([pendingMetadata]);
      }
      expect(providerRequests).toEqual([]);
    },
  );
});
