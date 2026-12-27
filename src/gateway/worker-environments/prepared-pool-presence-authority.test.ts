import { afterEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { makeClient } from "../server-broadcast.test-helpers.js";
import { startWorkerHumanPresence } from "../server/client-human-presence.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import type { PreparedPoolPresenceDemand } from "./prepared-pool-presence.types.js";
import { usePreparedPoolFixture } from "./prepared-pool.test-support.js";
import { createWorkerProviderIntent } from "./provider-intent.js";

vi.mock("../../agents/github-tool-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/github-tool-identity.js")>()),
  prepareGitHubReadIdentity: async ({ assertActive }: { assertActive: () => void }) => ({
    selection: { source: "anonymous" },
    assertSelected: assertActive,
    revalidate: async () => assertActive(),
  }),
}));

const f = usePreparedPoolFixture();
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllGlobals();
});

async function fixture() {
  f.config.agents = { entries: { main: {} } };
  setRuntimeConfigSnapshot(f.config);
  let commit = "a".repeat(40);
  let recipe = "b".repeat(40);
  const url = "https://github.com/acme/project.git";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      const metadata = {
        node_id: "R_presence_fixture",
        clone_url: url,
        private: false,
        default_branch: "main",
      };
      if (pathname === "/graphql") {
        return Response.json({
          data: {
            node: {
              ...metadata,
              __typename: "Repository",
              object: { __typename: "Commit", sha: commit, tree: { sha: "c".repeat(40) } },
            },
          },
        });
      }
      if (pathname.includes("/commits/")) {
        return Response.json({
          sha: commit,
          commit: { tree: { sha: "c".repeat(40) } },
          tree: { sha: "c".repeat(40) },
        });
      }
      if (pathname.includes("/git/trees/")) {
        return Response.json({
          sha: "c".repeat(40),
          truncated: false,
          tree: [{ path: ".devcontainer.json", type: "blob", mode: "100644", sha: recipe }],
        });
      }
      if (pathname.includes("/git/blobs/")) {
        const content = '{"onCreateCommand":"echo setup"}';
        return Response.json({
          sha: recipe,
          encoding: "base64",
          size: content.length,
          content: Buffer.from(content).toString("base64"),
        });
      }
      return Response.json(metadata);
    }),
  );
  const intents = createWorkerProviderIntent(f.intentOwnerOptions("presence-authority"));
  let demand: PreparedPoolPresenceDemand | undefined;
  const warn = vi.fn();
  const refreshIdle = vi.fn();
  const owner = f.pool({
    prepareIntent: intents.prepareIntent,
    assertIntentCurrent: intents.assertPreparedIntentCurrent,
    refreshIdle,
    warn,
    resolveHumanPresenceDemand: () => ({
      profileId: "development",
      executionMode: "worker-turn",
      repository: { agentId: "main", url, ref: "main" },
    }),
    presenceDemandStore: {
      read: async () => demand,
      write: async (value, assertCurrent) => {
        assertCurrent();
        demand = value ?? undefined;
        return demand;
      },
    },
  });
  const clients = new GatewayClientRegistry();
  const { client } = makeClient("presence-browser", "operator", ["operator.sessions.write"]);
  client.connect.client = {
    id: "openclaw-control-ui",
    version: "test",
    platform: "test",
    mode: "webchat",
  };
  client.authenticatedUserId = "presence-person";
  client.internal = { authenticatedControlUi: true };
  clients.add(client);
  const sidecars: Array<{ stop: () => void }> = [];
  f.releases.push(() => sidecars.forEach((sidecar) => sidecar.stop()));
  const start = () =>
    startWorkerHumanPresence({
      clients,
      service: owner,
      log: { warn },
      registerSidecar: (sidecar) => sidecars.push(sidecar),
    });
  const seed = async (runSetupScript = true) => {
    const intent = await intents.prepareIntent("development", {
      repository: { agentId: "main", url, ref: "main" },
      executionMode: "worker-turn",
      setupAuthorized: true,
      runSetupScript,
    });
    const admitted = intent.profileSnapshot.project!;
    if (!("source" in admitted)) {
      throw new Error("Expected admitted repository");
    }
    const { preparation, ...project } = admitted;
    demand = {
      revision: 1,
      profileId: "development",
      requestedRef: "main",
      preparationKey: preparation!.key,
      project,
      lastPresentAtMs: f.nowMs,
      retireAtMs: null,
    };
    const row = await f.store.createIntent({
      environmentId: "authorized-reserve",
      provisionOperationId: "authorized-reserve",
      providerId: f.provider.id,
      profileId: "development",
      profileSnapshot: intent.profileSnapshot,
      preparation: {
        purpose: "reserve",
        key: intent.profileSnapshot.project!.preparation!.key,
        demandAtMs: f.nowMs,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
      },
    });
    return f.ready(row);
  };
  return {
    owner,
    warn,
    start,
    seed,
    refreshIdle,
    demand: () => demand,
    advance: (changeRecipe = false) => {
      commit = "d".repeat(40);
      if (changeRecipe) {
        recipe = "e".repeat(40);
      }
      f.nowMs += 60_000;
    },
  };
}

it("hands an authorized reserve's recipe to presence admission at the new head", async () => {
  const p = await fixture();
  await p.seed();
  await p.start();
  p.advance();
  await p.owner.schedule();
  expect(p.demand()?.project.baseCommit).toBe("d".repeat(40));
  expect(p.refreshIdle).toHaveBeenCalledOnce();
  expect(p.warn).not.toHaveBeenCalled();
});

it("keeps sidecar startup and retry alive without setup authority, warning once per cause", async () => {
  const p = await fixture();
  await expect(p.start()).resolves.toBeUndefined();
  await p.owner.schedule();
  expect(p.warn).toHaveBeenCalledOnce();
  expect(f.reserves()).toHaveLength(0);
  expect(p.refreshIdle).not.toHaveBeenCalled();
  await p.seed();
  await p.owner.schedule();
  expect(p.demand()).toBeDefined();
  expect(p.warn).toHaveBeenCalledOnce();
});

it.each(["changed", "disabled"] as const)("never borrows %s setup authority", async (mode) => {
  const p = await fixture();
  await p.seed(mode !== "disabled");
  if (mode === "changed") {
    p.advance(true);
  }
  await expect(p.start()).resolves.toBeUndefined();
  await p.owner.schedule();
  expect(p.refreshIdle).not.toHaveBeenCalled();
  expect(p.warn).toHaveBeenCalledOnce();
});

it("contains idle refresh failures, warns once per cause, and retries after recovery", async () => {
  const p = await fixture();
  await p.seed();
  await p.start();
  p.advance();
  p.refreshIdle.mockRejectedValue(new Error("synthetic refresh failure"));
  await p.owner.schedule();
  await p.owner.schedule();
  expect(p.warn).toHaveBeenCalledOnce();
  p.refreshIdle.mockRejectedValue(new Error("different refresh failure"));
  await p.owner.schedule();
  expect(p.warn).toHaveBeenCalledTimes(2);
  p.refreshIdle.mockRejectedValue(new Error("synthetic refresh failure"));
  await p.owner.schedule();
  expect(p.warn).toHaveBeenCalledTimes(2);
  p.refreshIdle.mockResolvedValue(undefined);
  await p.owner.schedule();
  p.refreshIdle.mockRejectedValue(new Error("different refresh failure"));
  await p.owner.schedule();
  expect(p.warn).toHaveBeenCalledTimes(3);
});
