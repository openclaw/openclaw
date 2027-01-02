// oxfmt-ignore
import {
  SESSION_ID,
  SESSION_KEY,
  commandResult,
  commands,
  createTestGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  persistClaimPublicationWorkspace,
} from "./github-publication.test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "../agents/tools/github-publish-tool.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { removeProjectRegistry } from "../projects/project-registry.js";
import {
  ensureProjectRegistrySchema,
  insertProjectRegistryInDatabase,
} from "../projects/project-registry.kernel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { updateUserGitHubConnection } from "../state/user-github-connections.test-support.js";
import {
  callPersonalPublicationRpc,
  createPersonalPublicationFixture,
  personalPublicationAccount,
  personalPublicationRequest,
} from "./github-personal-publication.test-support.js";
import {
  createRequesterPolicyFixture,
  publicationGuestEmail,
} from "./github-publication-requester.test-support.js";
import { readPersonalGitHubPublicationAsync } from "./github-publication-store-async.js";
import { readGitHubPublicationRequest } from "./github-publication-store.worker.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import {
  REQUEST,
  seedActivePlacement,
} from "./worker-environments/placement-dispatch-test-fixtures.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { seedAttachedPlacementEnvironment } from "./worker-environments/placement-test-fixtures.js";

const mocks = githubPublicationTestMocks();
const publisher = { source: "system-configured" as const, accountId: 42, login: "roboclaw-bot" };
const obsolete = { ...publisher, accountId: 41, login: "previous-publisher" };
const rejection = (idempotencyKey: string) => ({
  code: "GITHUB_PUBLICATION_SELECTION_REJECTED",
  idempotencyKey,
});

async function sharedAdmission(
  surface: "local" | "deferred" | "claim",
  environmentId = "publication-worker",
) {
  if (surface !== "local") {
    await persistClaimPublicationWorkspace();
  }
  const database = openOpenClawStateDatabase();
  const db = database.db;
  const placements = createWorkerSessionPlacementStore({ database });
  const coordinator = createTestGitHubPublicationCoordinator({ placements });
  const sessionId = surface === "local" ? SESSION_ID : REQUEST.sessionId;
  const sessionKey = surface === "local" ? SESSION_KEY : REQUEST.sessionKey;
  const claimTurn = (claimId: string, runId: string) =>
    placements.claimTurn({
      sessionId,
      sessionKey,
      agentId: "main",
      claimId,
      runId,
      owner:
        surface === "local" ? { kind: "local" } : { kind: "worker", environmentId, ownerEpoch: 2 },
    });
  if (surface !== "local") {
    seedAttachedPlacementEnvironment(database, {
      environmentId,
      sessionId,
      ownerEpoch: 2,
    });
    await seedActivePlacement(placements, { environmentId, ownerEpoch: 2 });
  }
  const claim =
    surface === "claim" ? await claimTurn("publication-claim", "publication-run") : undefined;
  const key = `selected-${surface}`;
  const request = { sessionKey, agentId: "main", idempotencyKey: key };
  const requestClaim = (turn: Awaited<ReturnType<typeof claimTurn>>, idempotencyKey: string) =>
    coordinator.requestForClaimV2({ ...request, claim: turn, idempotencyKey });
  return {
    db,
    key,
    placements,
    claimTurn,
    requestClaim,
    read: (idempotencyKey = key) => readGitHubPublicationRequest(db, { sessionId, idempotencyKey }),
    request: (expected = obsolete) =>
      claim
        ? coordinator.requestForClaimV2({
            ...request,
            claim,
            expectedPublisher: expected,
          })
        : coordinator.requestForSessionV2({
            ...request,
            selection: { source: "shared", expected },
          }),
  };
}

function holdIdentity(identity: unknown) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  mocks.prepareIdentity.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return identity;
  });
  return { entered, release };
}

describe("GitHub publication selection admission", () => {
  installGitHubPublicationTestHarness();
  afterEach(() => vi.unstubAllGlobals());

  it.each(["local", "deferred"] as const)(
    "rejects a stale %s turn claim after awaited identity verification",
    async (surface) => {
      const { read, placements, requestClaim, claimTurn } = await sharedAdmission(
        surface,
        "environment-1",
      );
      const claim = await claimTurn("claim-1", "run-1");
      const { entered, release } = holdIdentity(await mocks.prepareIdentity());
      const pending = requestClaim(claim, "publish-stale").catch((error: unknown) => error);
      let result: unknown;
      try {
        await Promise.race([
          entered.promise,
          pending.then((error) => {
            throw error;
          }),
        ]);
        await placements.releaseTurn(claim);
      } finally {
        release.resolve();
        result = await pending;
      }

      expect(result).toBeInstanceOf(Error);
      expect(result).toMatchObject({
        message: "GitHub publication turn ended. Retry the publication.",
      });
      expect(read("publish-stale")).toBeUndefined();
      expect(commands).toEqual([]);
    },
  );

  it.each(["local", "deferred"] as const)(
    "rejects reuse of a %s publication idempotency key by a later turn",
    async (surface) => {
      const { placements, requestClaim, claimTurn, read } = await sharedAdmission(
        surface,
        "environment-idempotency",
      );
      const firstClaim = await claimTurn("claim-first", "run-first");
      const admitted = await requestClaim(firstClaim, "reused-worker-call");
      expect(read("reused-worker-call")).toMatchObject({
        request_id: admitted.requestId,
        claim_id: "claim-first",
        run_id: "run-first",
        status: "requested",
      });
      expect(commands).toEqual([]);
      await placements.releaseTurn(firstClaim);
      const secondClaim = await claimTurn("claim-second", "run-second");

      await expect(requestClaim(secondClaim, "reused-worker-call")).rejects.toThrow(
        "idempotency key was reused",
      );
    },
  );

  it.each([
    ["publish", "agent:main:main", "research", undefined],
    ["publish", "global", "---", undefined],
    ["publish", "global", "retired", undefined],
    ["publish", "agent:research:main", "research", "ops"],
    ["publish", "agent:research:main", "research", "retired"],
    ["status", "agent:main:main", "research", undefined],
  ] as const)(
    "rejects %s for %s owned by %s (fixed owner: %s)",
    async (method, sessionKey, agentId, fixedOwner) => {
      const fixture = await createPersonalPublicationFixture();
      fixture.config.agents = {
        ownership: "explicit",
        entries: { ops: {}, research: {} },
        ...(fixedOwner ? { defaults: { sessionStore: { agentId: fixedOwner } } } : {}),
      };
      if (fixedOwner) {
        fixture.config.session = { scope: "global", store: "/synthetic/fixed.sqlite" };
      }
      fixture.client.connect.scopes = ["operator.admin"];
      const stopEffect = () => {
        throw new Error("Publication effect reached before owner validation");
      };
      const effects = (["requestPersonalForSessionV2", "confirmPersonalV2"] as const).map(
        (effect) => vi.spyOn(fixture.coordinator, effect).mockImplementation(stopEffect),
      );
      const params = {
        ...(method === "publish"
          ? personalPublicationRequest(fixture, "invalid-owner")
          : { requestId: fixture.generation }),
        sessionKey,
        agentId,
      };
      const response = await callPersonalPublicationRpc(
        fixture,
        `sessions.github.${method}`,
        params,
      );
      expect
        .soft(response)
        .toMatchObject([
          false,
          undefined,
          { code: "INVALID_REQUEST", message: expect.stringMatching(/agent/i) },
        ]);
      effects.forEach((effect) => expect.soft(effect).not.toHaveBeenCalled());
      expect(commands).toEqual([]);
    },
  );

  it.each(["local", "deferred"] as const)(
    "does not reinterpret an existing %s receipt as a pre-admission rejection",
    async (surface) => {
      const fixture = await sharedAdmission(surface);
      await fixture.request(publisher);
      const before = fixture.read();
      const effects = [...commands];
      const error = await fixture.request().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty("rejection.idempotencyKey");
      expect(fixture.read()).toEqual(before);
      expect(commands).toEqual(effects);
    },
  );

  it("observes a same-key claim admission committed while identity preparation awaits", async () => {
    const fixture = await sharedAdmission("claim");
    const { entered, release } = holdIdentity(await mocks.prepareIdentity());
    const stale = fixture.request().catch((caught: unknown) => caught);
    await entered.promise;
    let admitted;
    try {
      admitted = await fixture.request(publisher);
    } finally {
      release.resolve();
    }
    const error = await stale;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("rejection.idempotencyKey");
    expect(fixture.read()?.request_id).toBe(admitted.requestId);
    expect(commands).toEqual([]);
  });

  it("does not make a key-wide promise when another invocation is still preparing", async () => {
    const fixture = await sharedAdmission("local");
    const { entered, release } = holdIdentity(await mocks.prepareIdentity());
    const pending = fixture.request(publisher);
    await entered.promise;
    let error: unknown;
    try {
      error = await fixture.request().catch((caught: unknown) => caught);
      expect(fixture.read()).toBeUndefined();
    } finally {
      release.resolve();
    }
    const admitted = await pending;
    expect(error).toMatchObject({ rejection: rejection(fixture.key) });
    expect(fixture.read()?.request_id).toBe(admitted.requestId);
    expect(commands.filter((args) => args.includes("push"))).toHaveLength(1);
    expect(commands.filter((args) => args.includes("POST"))).toHaveLength(1);
  });

  it("does not forget a receipt already observed before an awaited identity refresh", async () => {
    const fixture = await sharedAdmission("deferred");
    await fixture.request(publisher);
    mocks.refreshIdentity.mockImplementationOnce(async () => {
      fixture.db
        .prepare("DELETE FROM github_publication_requests WHERE idempotency_key = ?")
        .run(fixture.key);
    });
    const error = await fixture.request().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("rejection.idempotencyKey");
    expect(fixture.read()).toBeUndefined();
    expect(commands).toEqual([]);
  });

  it("returns exact personal pre-insert rejection details when selection changes during snapshot capture", async () => {
    const fixture = await createPersonalPublicationFixture();
    const key = "personal-rejected-snapshot";
    const request = personalPublicationRequest(fixture, key);
    const rotate = () =>
      updateUserGitHubConnection(
        fixture.owner,
        (current) => ({ ...current!, generation: "f7cb52c6-1d4f-4012-aeae-e31b00f41456" }),
        () => {},
      );
    const run = mocks.runCommand.getMockImplementation()!;
    mocks.runCommand.mockImplementation(async (args: string[], options?: { input?: string }) => {
      const result = await run(args, options);
      if (args.includes("write-tree")) {
        rotate();
      }
      return result;
    });
    const response = await callPersonalPublicationRpc(fixture, "sessions.github.publish", request);
    expect(response[0]).toBe(false);
    expect(
      await readPersonalGitHubPublicationAsync(fixture.owner, {
        sessionId: SESSION_ID,
        idempotencyKey: key,
      }),
    ).toBeUndefined();
    expect(commands.some((args) => args.includes("push") || args.includes("POST"))).toBe(false);
    expect(response).toMatchObject([false, undefined, { details: rejection(key) }]);
  });

  it("keeps an accepted personal pre-claim identity stop attached to its durable receipt", async () => {
    const fixture = await createPersonalPublicationFixture();
    const { coordinator, action } = fixture;
    fixture.runtime.verifiedAccount = { ...personalPublicationAccount, login: "renamed-account" };
    const key = "accepted-personal-pre-claim";
    const response = await callPersonalPublicationRpc(
      fixture,
      "sessions.github.publish",
      personalPublicationRequest(fixture, key),
    );
    expect(response[0]).toBe(false);
    expect(response[2]).not.toHaveProperty("details");
    const row = await readPersonalGitHubPublicationAsync(fixture.owner, {
      sessionId: SESSION_ID,
      idempotencyKey: key,
    });
    expect(row).toMatchObject({ status: "requested", execution_id: null });
    expect(
      await coordinator.personalStatusAsync(action, action, row!.request_id, undefined),
    ).toMatchObject({
      result: { status: "failed", code: "identity_changed" },
      confirmation: null,
    });
    const options = await callPersonalPublicationRpc(fixture, "sessions.github.options");
    expect(options[0]).toBe(true);
    expect(options[1].pendingPersonal).toMatchObject({ result: { requestId: row!.request_id } });
    expect(commands.some((args) => args.includes("push") || args.includes("POST"))).toBe(false);
  });
});

describe("project issue creation through the guest tool and registered Gateway method", () => {
  const input = {
    action: "create_issue",
    title: "Broken link",
    body: "The handbook link is missing.",
  };
  const url = "https://github.com/Example/Handbook/issues/7";

  async function fixture(bindProject = true) {
    const f = await createRequesterPolicyFixture({
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
    });
    ensureProjectRegistrySchema({ database: f.database });
    const project = insertProjectRegistryInDatabase(f.database.db, {
      source: "registered",
      displayName: "Handbook",
      repoRoot: "/registered/handbook",
      originUrl: "https://github.com/Example/Handbook.git",
    });
    await upsertSessionEntryCore(f.guestSource.session, {
      projectId: bindProject ? project.id : undefined,
      worktree: undefined,
    });
    expect(loadSessionEntryReadOnly(f.guestSource.session)?.worktree).toBeUndefined();
    const visibility = vi.fn<typeof fetch>(async () => Response.json({ visibility: "public" }));
    vi.stubGlobal("fetch", visibility);
    mocks.runCommand
      .mockReset()
      .mockResolvedValue(commandResult(JSON.stringify({ number: 7, url, authorId: 42 })));
    const registry = createRequestGatewayMethodRegistry();
    const context = createGatewayRequestContext(
      makeContextParams({
        getAttachedGatewayMethodRegistry: () => registry,
      }),
    );
    const invoke = async (args: Record<string, unknown>, client = f.guestSource.client) => {
      const operator = await prepareGatewayOperatorRunAuthority({
        client,
        context: f.guestSource.context,
      });
      try {
        return await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: SESSION_KEY,
            operatorAuthority: operator?.authority,
            gatewayContextResolver: () => context,
          },
          () =>
            createGitHubPublishTool({ publicationAvailable: false }).execute("file-issue", args),
        );
      } finally {
        operator?.release();
      }
    };
    return { f, invoke, project, visibility };
  }

  installGitHubPublicationTestHarness({ creatorEmail: publicationGuestEmail, sandbox: "required" });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("files as the selected publisher without a worktree, then refuses if the project goes private", async () => {
    const { invoke, visibility } = await fixture();
    const result = await invoke(input);
    expect(result.details).toEqual({ status: "created", url });
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
    expect(mocks.runCommand).toHaveBeenCalledWith(
      expect.arrayContaining([
        "gh",
        "api",
        "--hostname",
        "github.com",
        "POST",
        "repos/example/handbook/issues",
        "--input",
        "-",
      ]),
      expect.objectContaining({
        env: expect.objectContaining({ GH_CONFIG_DIR: "/private/github-profile" }),
        input: JSON.stringify({ title: input.title, body: input.body }),
      }),
    );
    visibility.mockImplementation(async () => Response.json({ visibility: "private" }));
    await expect(invoke(input)).rejects.toThrow(/no registered GitHub repository available/);
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
  });
  it("does not file after the project is unregistered while preparing the GitHub account", async () => {
    const { f, invoke, project } = await fixture();
    const { entered, release } = holdIdentity(await mocks.prepareIdentity());
    const pending = invoke(input);
    const settled = pending.catch((error: unknown) => error);
    try {
      await Promise.race([entered.promise, pending]);
      expect(await removeProjectRegistry(project)).toBe(true);
      expect(loadSessionEntryReadOnly(f.guestSource.session)?.projectId).toBe(project.id);
    } finally {
      release.resolve();
      await settled;
    }
    await expect(pending).rejects.toThrow(/no registered GitHub repository available/);
    expect(mocks.runCommand).not.toHaveBeenCalled();
  });
  it("rejects read-only callers and foreign targets before any write", async () => {
    const { f, invoke } = await fixture();
    const guest = f.guestSource.client;
    await expect(
      invoke(input, {
        ...guest,
        connect: { ...guest.connect, scopes: ["operator.sessions.read"] },
      }),
    ).rejects.toThrow();
    await expect(invoke({ ...input, repository: "other/repo" })).rejects.toThrow();
    expect(mocks.runCommand).not.toHaveBeenCalled();
  });
  it("does not guess a repository in a conversation without a project", async () => {
    const { f, invoke } = await fixture(false);
    expect(loadSessionEntryReadOnly(f.guestSource.session)?.projectId).toBeUndefined();
    const refused = invoke(input);
    await expect(refused).rejects.toThrow(/registered GitHub project/);
    await expect(refused).rejects.toThrow(/If .*Sessions.*Projects.*Register project/);
    await expect(refused).rejects.toThrow(
      /operator\.admin.*openclaw gateway call projects\.register/,
    );
    await expect(
      invoke({ action: "create_comment", issueNumber: 7, body: "Update" }),
    ).rejects.toThrow(/Comment from .*If .*Register project/);
    expect(mocks.runCommand).not.toHaveBeenCalled();
  });
  it("directs archived project conversations to unarchive, not register again", async () => {
    const { f, invoke } = await fixture();
    await upsertSessionEntryCore(f.guestSource.session, { archivedAt: Date.now() });
    const refused = invoke(input);
    await expect(refused).rejects.toThrow(/Unarchive.*active conversation/);
    await expect(refused).rejects.not.toThrow(/Register project|projects\.register/);
    expect(mocks.runCommand).not.toHaveBeenCalled();
  });
  it("does not retry or claim success after a lost GitHub response", async () => {
    const { invoke } = await fixture();
    mocks.runCommand.mockRejectedValue(new Error("connection closed"));
    await expect(invoke(input)).rejects.toThrow(/unconfirmed.*check.*issues before submitting/i);
    expect(mocks.runCommand.mock.calls.filter(([args]) => args.includes("POST"))).toHaveLength(1);
  });
  const comment = { action: "create_comment", issueNumber: 7, body: "Fixed in **main**." };
  const dispatchSecond = Math.ceil(Date.now() / 1000) * 1000;
  const createdAt = (seconds: number) =>
    new Date(dispatchSecond + seconds * 1000).toISOString().replace(".000Z", "Z");
  const lostResponseFixture = async () => {
    const prepared = await fixture();
    vi.useFakeTimers({ now: dispatchSecond + 100, toFake: ["Date"] });
    return prepared;
  };
  const postedComment = {
    id: 900,
    url: "https://github.com/Example/Handbook/pull/7#issuecomment-900",
    body: comment.body,
    authorId: 42,
    createdAt: createdAt(0),
  };
  const otherComment = {
    ...postedComment,
    id: 901,
    url: postedComment.url.replace("900", "901"),
  };
  const filedIssue = {
    number: 7,
    url,
    title: input.title,
    body: input.body,
    authorId: 42,
    createdAt: createdAt(0),
  };
  it.each([
    { name: "comment", args: comment, item: postedComment, status: "posted", seconds: 0 },
    { name: "issue", args: input, item: filedIssue, status: "created", seconds: 2 },
  ])("returns the $name GitHub accepted when its response was lost", async (scenario) => {
    const { args, item, status, seconds } = scenario;
    const { invoke } = await lostResponseFixture();
    mocks.runCommand
      .mockImplementationOnce(async () => {
        vi.setSystemTime(dispatchSecond + 2100);
        throw new Error("connection closed");
      })
      .mockResolvedValueOnce(
        commandResult(
          JSON.stringify([
            { ...item, authorId: 7 },
            { ...item, body: "Other" },
            { ...item, createdAt: createdAt(3) },
            { ...item, createdAt: createdAt(seconds) },
          ]),
        ),
      );
    await expect(invoke(args)).resolves.toMatchObject({ details: { status, url: item.url } });
    expect(mocks.runCommand.mock.calls.map(([argv]) => argv[argv.indexOf("--method") + 1])).toEqual(
      ["POST", "GET"],
    );
    const lookup = mocks.runCommand.mock.calls[1]?.[0].find((arg: string) =>
      arg.includes("since="),
    );
    const [endpoint, query] = lookup?.split("?") ?? [];
    expect(endpoint).toBe(
      item === postedComment
        ? "repos/example/handbook/issues/7/comments"
        : "repos/example/handbook/issues",
    );
    expect(new URLSearchParams(query).get("since")).toBe(createdAt(0));
  });
  it.each([
    { name: "nothing matches", items: [{ ...postedComment, authorId: 7 }] },
    { name: "two comments match", items: [postedComment, otherComment] },
    {
      name: "the only match was created after the attempt ended",
      items: [{ ...otherComment, createdAt: createdAt(1) }],
    },
    {
      name: "the match is older",
      items: [{ ...postedComment, createdAt: createdAt(-1) }],
    },
    {
      name: "the list is incomplete",
      items: [
        postedComment,
        ...Array.from({ length: 99 }, () => ({ ...otherComment, body: "Other" })),
      ],
    },
  ])("keeps a lost comment unconfirmed when $name", async ({ items }) => {
    const { invoke } = await lostResponseFixture();
    mocks.runCommand
      .mockRejectedValueOnce(new Error("connection closed"))
      .mockResolvedValueOnce(commandResult(JSON.stringify(items)));
    await expect(invoke(comment)).rejects.toThrow(/comment is unconfirmed/);
    expect(mocks.runCommand).toHaveBeenCalledTimes(2);
  });
  it("does not look up a lost comment after the project goes private", async () => {
    const { invoke, visibility } = await fixture();
    mocks.runCommand.mockImplementationOnce(async () => {
      visibility.mockImplementation(async () => Response.json({ visibility: "private" }));
      throw new Error("connection closed");
    });
    await expect(invoke(comment)).rejects.toThrow(/comment is unconfirmed/);
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
  });
  it("posts a guest comment only in its registered project", async () => {
    const { body } = comment;
    const commentUrl = "https://github.com/Example/Handbook/pull/7#issuecomment-900";
    const { invoke, visibility } = await fixture();
    mocks.runCommand.mockResolvedValue(
      commandResult(JSON.stringify({ id: 900, url: commentUrl, body, authorId: 42 })),
    );
    await expect(invoke(comment)).resolves.toMatchObject({
      details: { status: "posted", url: commentUrl },
    });
    visibility.mockImplementation(async () => Response.json({ visibility: "private" }));
    await expect(invoke(comment)).rejects.toThrow(/no registered GitHub repository available/);
    expect(mocks.runCommand).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["POST", "repos/example/handbook/issues/7/comments"]),
      expect.objectContaining({ input: JSON.stringify({ body }) }),
    );
  });
});
