import { expect, it, vi } from "vitest";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveVisibleSessionReference } from "./sessions-resolution.js";

const callGateway = vi.fn();

async function seed(sessionKey: string, privateSession: boolean, spawnedBy?: string) {
  await upsertSessionEntryCore(
    {
      agentId: "main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionKey,
    },
    {
      sessionId: sessionKey.replaceAll(":", "-"),
      updatedAt: 1,
      ...(privateSession ? { privateSession: true } : {}),
      ...(spawnedBy ? { spawnedBy, parentSessionKey: spawnedBy } : {}),
    },
  );
}

function resolveFrom(
  requesterSessionKey: string,
  key: string,
  action: "history" | "send" | "status",
) {
  return resolveVisibleSessionReference({
    action,
    cfg: {},
    resolvedSession: {
      ok: true,
      key,
      displayKey: key,
      resolvedViaSessionId: false,
      requesterOwned: false,
    },
    requesterSessionKey,
    requesterAgentId: "main",
    restrictToSpawned: true,
    visibilitySessionKey: key,
    callGateway,
  });
}

it.each(["history", "send", "status"] as const)(
  "hides a private session from %s calls made by other sessions",
  async (action) => {
    await withOpenClawTestState({ label: `private-${action}` }, async () => {
      await seed("agent:main:private:sealed", true);
      await seed("agent:main:subagent:sealed-child", true);
      await seed("agent:main:private:other", true);
      for (const [requester, target] of [
        ["agent:main:main", "agent:main:private:sealed"],
        ["agent:main:main", "agent:main:subagent:sealed-child"],
        ["agent:main:private:other", "agent:main:private:sealed"],
      ]) {
        await expect(resolveFrom(requester!, target!, action)).resolves.toMatchObject({
          ok: false,
          status: "forbidden",
        });
      }
    });
  },
);

it("keeps a private session reachable from itself and normal sessions reachable", async () => {
  await withOpenClawTestState({ label: "private-self" }, async () => {
    await seed("agent:main:private:sealed", true);
    await seed("agent:main:telegram:direct:111", false);
    await expect(
      resolveFrom("agent:main:private:sealed", "agent:main:private:sealed", "history"),
    ).resolves.toMatchObject({ ok: true, key: "agent:main:private:sealed" });
    await expect(
      resolveFrom("agent:main:main", "agent:main:telegram:direct:111", "history"),
    ).resolves.toMatchObject({ ok: true, key: "agent:main:telegram:direct:111" });
  });
});

it("keeps a private session and its own spawned child reachable from each other", async () => {
  await withOpenClawTestState({ label: "private-lineage" }, async () => {
    const parent = "agent:main:private:sealed";
    const child = "agent:main:subagent:sealed-child";
    await seed(parent, true);
    await seed(child, true, parent);
    await expect(resolveFrom(parent, child, "history")).resolves.toMatchObject({
      ok: true,
      key: child,
    });
    await expect(resolveFrom(child, parent, "send")).resolves.toMatchObject({
      ok: true,
      key: parent,
    });
    await expect(resolveFrom("agent:main:private:other", child, "history")).resolves.toMatchObject({
      ok: false,
      status: "forbidden",
    });
  });
});

it("keeps a private session and an independent session it created reachable from each other", async () => {
  await withOpenClawTestState({ label: "private-creator" }, async () => {
    const creator = "agent:main:private:sealed";
    const created = "agent:main:dashboard:independent";
    await seed(creator, true);
    await upsertSessionEntryCore(
      {
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        sessionKey: created,
      },
      {
        sessionId: "independent",
        updatedAt: 1,
        privateSession: true,
        $creatorSession: {
          sessionKey: creator,
          sessionId: creator.replaceAll(":", "-"),
          requesterSenderIsOwner: true,
          spawnDepth: 1,
        },
      },
    );
    await expect(resolveFrom(creator, created, "send")).resolves.toMatchObject({
      ok: true,
      key: created,
    });
    await expect(resolveFrom(created, creator, "history")).resolves.toMatchObject({
      ok: true,
      key: creator,
    });
    await expect(resolveFrom("agent:main:private:other", created, "send")).resolves.toMatchObject({
      ok: false,
      status: "forbidden",
    });
  });
});
