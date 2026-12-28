import { beforeEach, expect, it, vi } from "vitest";
import { dockerPersistentTargetToEngineTarget } from "../../agents/sandbox/docker-persistent-target.js";
import { acquireSandboxRuntimeUse } from "../../agents/sandbox/registry-lifecycle.js";
import {
  readRegistry,
  readRegistryEntry,
  reserveSandboxRegistryEntry,
  updateRegistry,
} from "../../agents/sandbox/registry.js";
import { useSandboxRegistryState } from "../../agents/sandbox/registry.test-support.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { sandboxHandlers } from "./sandbox.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestOptions } from "./types.js";

const LOCAL = "unix:///var/run/docker.sock";
const OTHER = "unix:///run/other/docker.sock";
const docker = vi.hoisted(() => ({ down: new Set<string>(), hangs: false, removed: 0 }));
// mock-isolation: Only the Docker connection is synthetic; registry, lock and removal are real.
vi.mock("../../agents/sandbox/container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/container-engine.js")>()),
  execContainer: async (engine: { globalArgs?: string[] }, args: string[]) => {
    if (docker.down.has(engine.globalArgs?.[1] ?? "")) {
      return { code: 0, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    }
    if (docker.hangs) {
      throw createAbortError("Aborted");
    }
    if (args[0] === "rm") {
      docker.removed++;
    }
    return args[0] === "info" || args[0] === "rm"
      ? { code: 0, stdout: "daemon-a", stderr: "" }
      : { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` };
  },
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => ({ agents: { defaults: { sandbox: { mode: "all" } } } }),
}));

const fixture = useSandboxRegistryState("sandbox-recreate-");
beforeEach(() => {
  docker.down.clear();
  docker.hangs = false;
  docker.removed = 0;
});

async function addSandbox(
  containerName: string,
  chatKey: string,
  endpoint = LOCAL,
  workspace = "workspace",
  layout: Partial<Parameters<typeof resolveSandboxWorkspaceLayoutPaths>[0]> = {},
) {
  const workspaceDir = `${fixture.root}/${workspace}`;
  const { scopeKey: sessionKey } = resolveSandboxWorkspaceLayoutPaths({
    cfg: { scope: "session", workspaceAccess: "none", workspaceRoot: fixture.root },
    rawSessionKey: chatKey,
    workspaceDir,
    ...layout,
  });
  const now = Date.now();
  await updateRegistry({
    containerName,
    sessionKey,
    backendId: endpoint === "ssh" ? "ssh" : "docker",
    workspaceDir,
    createdAtMs: now,
    lastUsedAtMs: now,
    image: "fixture",
    ...(endpoint === "ssh"
      ? {}
      : {
          backendTarget: dockerPersistentTargetToEngineTarget({
            kind: "docker",
            endpoint,
            daemonId: "daemon-a",
          }),
        }),
  });
  return (await readRegistryEntry(containerName))!;
}

async function recreate(params: Record<string, unknown>, sessionMutationCommitGuard?: () => void) {
  const respond = vi.fn();
  const request = {
    req: { type: "req", id: "req-1", method: "sandbox.recreate", params },
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {},
    ...(sessionMutationCommitGuard ? { sessionMutationCommitGuard } : {}),
  } as unknown as GatewayRequestOptions;
  await sandboxHandlers["sandbox.recreate"]!(
    bindGatewayRequestHandlerMutationAuthority(
      request,
      { ...request, params } as unknown as GatewayRequestHandlerOptions,
      undefined,
    ),
  );
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload, error] = respond.mock.calls[0]!;
  return { ok, results: payload?.results, error };
}

const remaining = async () =>
  (await readRegistry()).entries.map((entry) => entry.containerName).toSorted();

it.each([
  [{ sessionKey: "agent:work:main" }, ["other", "work-sub"]],
  [{ sessionKey: "agent:work" }, ["other", "work", "work-sub"]],
  [{ agent: "work" }, ["other"]],
  [{ all: true }, []],
  [{ agent: "missing" }, ["other", "work", "work-sub"]],
])("removes the sandboxes selected by %j", async (params, left) => {
  await addSandbox("work", "agent:work:main");
  await addSandbox("work-sub", "agent:work:main:sub");
  await addSandbox("other", "agent:workshop:main");
  const { ok, results } = await recreate(params);
  expect(ok).toBe(true);
  expect(results).toHaveLength(3 - left.length);
  expect(await remaining()).toEqual(left);
});

it.each([
  {},
  { all: false },
  { agent: "" },
  { agent: "work:main" },
  { agent: "WORK" },
  { all: true, agent: "work" },
  { sessionKey: "agent:work:main", agent: "work" },
  { all: true, browser: true },
])("rejects %j without removing anything", async (params) => {
  await addSandbox("work", "agent:work:main");
  const { ok, error } = await recreate(params);
  expect(ok).toBe(false);
  expect(error.code).toBe("INVALID_REQUEST");
  expect(await remaining()).toEqual(["work"]);
});

it("selects one chat by its key and one workspace by the full key", async () => {
  const first = await addSandbox("a-first", "agent:main:a", LOCAL, "first");
  const second = await addSandbox("a-second", "agent:main:a", LOCAL, "second");
  await addSandbox("ab", "agent:main:ab");
  expect((await recreate({ sessionKey: first.sessionKey })).results).toMatchObject([
    { containerName: "a-first", status: "removed" },
  ]);
  expect(await remaining()).toEqual(["a-second", "ab"]);
  await addSandbox("a-first", "agent:main:a", LOCAL, "first");
  const { results } = await recreate({ sessionKey: "agent:main:a" });
  expect(results).toHaveLength(2);
  expect(results).toEqual(
    expect.arrayContaining([
      { containerName: "a-first", sessionKey: first.sessionKey, status: "removed" },
      { containerName: "a-second", sessionKey: second.sessionKey, status: "removed" },
    ]),
  );
  expect(await remaining()).toEqual(["ab"]);
});

const chat = "agent:work:main";
const cfg = (scope: "session" | "agent" | "shared") => ({
  cfg: { scope, workspaceAccess: "none" as const, workspaceRoot: "/tmp/sandboxes" },
});
it.each([
  { form: "one chat", key: chat, layout: cfg("session"), byChat: 2, byStem: 2 },
  {
    form: "a chat without agent prefix",
    key: "main",
    layout: cfg("session"),
    byChat: 2,
    byStem: 2,
  },
  {
    form: "an isolated chat",
    key: chat,
    layout: { ...cfg("agent"), isolationSubject: { kind: "session" as const, sessionKey: chat } },
    byChat: 2,
    byStem: 2,
  },
  {
    form: "a chat with library skills",
    key: chat,
    layout: {
      ...cfg("agent"),
      isolationSubject: { kind: "session" as const, sessionKey: `${chat}:skills:abc` },
    },
    byChat: 0,
    byStem: 2,
  },
  { form: "all chats of an agent", key: chat, layout: cfg("agent"), byChat: 0, byStem: 0 },
  {
    form: "all chats of a person",
    key: chat,
    layout: { ...cfg("agent"), isolationSubject: { kind: "profile" as const, profileId: "ann" } },
    byChat: 0,
    byStem: 0,
  },
])("matches the stored key of $form", async ({ key, layout, byChat, byStem }) => {
  const add = async () => [
    await addSandbox("first", key, LOCAL, "first", layout),
    await addSandbox("second", key, LOCAL, "second", layout),
  ];
  const [first] = await add();
  const fullKey = first!.sessionKey;
  const stem = fullKey.replace(/:workspace:.*$/, "");
  for (const [sessionKey, count] of [
    [key, byChat],
    [stem, byStem],
    [fullKey, 1],
  ] as const) {
    expect((await recreate({ sessionKey })).results, sessionKey).toHaveLength(count);
    await add();
  }
});

it("matches the sandbox shared by all chats only by its full key", async () => {
  const entry = await addSandbox("all", chat, LOCAL, "workspace", cfg("shared"));
  expect(entry.sessionKey).toBe("shared");
  expect((await recreate({ sessionKey: chat })).results).toEqual([]);
  expect((await recreate({ sessionKey: "shared" })).results).toHaveLength(1);
});

it("keeps the sandbox of a similarly named isolated chat", async () => {
  for (const [name, key] of [
    ["a", "agent:main:a"],
    ["ab", "agent:main:ab"],
  ] as const) {
    await addSandbox(name, key, LOCAL, "workspace", {
      isolationSubject: { kind: "session", sessionKey: key },
    });
  }
  await recreate({ sessionKey: "agent:main:a" });
  expect(await remaining()).toEqual(["ab"]);
});

it("says so when Docker does not answer", async () => {
  await addSandbox("work", "agent:work:main");
  docker.hangs = true;
  expect((await recreate({ all: true })).results).toEqual([
    expect.objectContaining({
      status: "failed",
      error:
        "Removal not confirmed: Docker did not answer in time. Fix the cause, then run this again with this sandbox's full key.",
    }),
  ]);
});

it("frees a sandbox stuck on removal with a second call once Docker is back", async () => {
  const entry = await addSandbox("work", "agent:work:main");
  docker.down.add(LOCAL);
  expect((await recreate({ all: true })).results).toEqual([
    {
      containerName: "work",
      sessionKey: entry.sessionKey,
      status: "failed",
      error: expect.stringContaining("Cannot connect to the Docker daemon"),
    },
  ]);
  docker.down.clear();
  await expect(reserveSandboxRegistryEntry(entry)).rejects.toThrow("is being removed");
  expect((await recreate({ all: true })).results).toMatchObject([{ status: "removed" }]);
  await expect(reserveSandboxRegistryEntry(entry)).resolves.toMatchObject({
    containerName: "work",
  });
});

it("does not claim a sandbox is still there when only saving its removal failed", async () => {
  const entry = await addSandbox("work", "agent:work:main");
  await addSandbox("other", "agent:other:main");
  const { db } = openOpenClawStateDatabase();
  db.exec(`CREATE TRIGGER refuse_removal BEFORE DELETE ON sandbox_registry_entries
    WHEN OLD.container_name = 'work' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
  const { results } = await recreate({ sessionKey: "agent:work:main" });
  expect(docker.removed).toBe(1);
  expect(results).toEqual([
    {
      containerName: "work",
      sessionKey: entry.sessionKey,
      status: "failed",
      error: expect.stringMatching(/^Removal not confirmed: .*full key\.$/),
    },
  ]);
  db.exec("DROP TRIGGER refuse_removal");
  expect((await recreate({ sessionKey: results[0].sessionKey })).results).toMatchObject([
    { containerName: "work", status: "removed" },
  ]);
  expect(await remaining()).toEqual(["other"]);
});

it("reports each sandbox and carries on after a failure", async () => {
  await addSandbox("a-unreachable", "agent:a:main", OTHER);
  await addSandbox("b-ssh", "agent:b:main", "ssh");
  await addSandbox("c-docker", "agent:c:main");
  docker.down.add(OTHER);
  const { results } = await recreate({ all: true });
  expect(
    Object.fromEntries(
      results.map((item: { containerName: string; status: string }) => [
        item.containerName,
        item.status,
      ]),
    ),
  ).toEqual({ "a-unreachable": "failed", "b-ssh": "failed", "c-docker": "removed" });
  expect(await remaining()).toEqual(["a-unreachable", "b-ssh"]);
  const { ok, error } = await recreate({ agent: "b" });
  expect(ok).toBe(false);
  expect(error.message).toContain("Only Docker sandboxes are supported here");
});

it("keeps a sandbox that is held without a chat turn until it is released", async () => {
  const entry = await addSandbox("work", "agent:work:main");
  {
    using _ = await acquireSandboxRuntimeUse({ scopeKey: entry.sessionKey });
    expect((await recreate({ all: true })).results).toMatchObject([
      { status: "in-use", error: expect.stringContaining("disable the stream automation") },
    ]);
    expect(await remaining()).toEqual(["work"]);
  }
  expect((await recreate({ all: true })).results).toMatchObject([{ status: "removed" }]);
});

it("keeps the container when access is lost after the removal has started", async () => {
  await addSandbox("work", "agent:work:main");
  let checks = 0;
  const { results } = await recreate({ all: true }, () => {
    if (++checks > 1) {
      throw new Error("access revoked");
    }
  });
  expect(docker.removed).toBe(0);
  expect(results).toMatchObject([
    { status: "failed", error: expect.stringContaining("access revoked") },
  ]);
  expect((await recreate({ all: true })).results).toMatchObject([{ status: "removed" }]);
  expect(docker.removed).toBe(1);
});

it("removes nothing further once the caller loses access and reports what was removed", async () => {
  await addSandbox("a", "agent:a:main");
  await addSandbox("b", "agent:b:main");
  const { results } = await recreate({ all: true }, () => {
    if (docker.removed > 0) {
      throw new Error("access revoked");
    }
  });
  expect(results).toMatchObject([
    { status: "removed" },
    { status: "failed", error: expect.stringContaining("access revoked") },
  ]);
  expect(docker.removed).toBe(1);
  expect(await remaining()).toHaveLength(1);
});
