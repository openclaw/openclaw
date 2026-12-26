import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  callPersonalPublicationRpc,
  createPersonalPublicationFixture,
  personalPublicationAccount,
  restartPersonalPublicationFixture,
} from "./github-personal-publication.test-support.js";
import {
  SESSION_ID,
  SESSION_KEY,
  commandResult,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  root,
} from "./github-publication.test-support.js";
import { listRepositoryGitHubPublicationsInDatabase } from "./github-repository-publication-read.worker.js";
import { readRepositoryGitHubPublicationInDatabase } from "./github-repository-publication-store.worker.js";
import {
  createRepositoryPublicationFixture,
  repositoryPublicationTestUrl as url,
} from "./github-repository-publication.test-support.js";

const readRepositoryGitHubPublication = (requestId: string) =>
  readRepositoryGitHubPublicationInDatabase(openOpenClawStateDatabase().db, requestId);

const mocks = githubPublicationTestMocks();
const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Synthetic checkpoints isolate publication from real repository and session state.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));

await import("./session-reset-service.js");
await import("../agents/embedded-agent.js");

installGitHubPublicationTestHarness();
afterEach(() => vi.unstubAllGlobals());
it("fences publication reservations when the Gateway owner restarts", async () => {
  await createRepositoryPublicationFixture(checkpoint);
  const person = await createPersonalPublicationFixture();
  const previous = person.placements;
  await expect(
    previous.withWorkspaceExclusion(SESSION_ID, async (assertOwned) => {
      await restartPersonalPublicationFixture(person);
      expect(assertOwned).toThrow("was aborted");
    }),
  ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
  await expect(previous.withWorkspaceExclusion(SESSION_ID, async () => {})).rejects.toMatchObject({
    code: "OPENCLAW_STATE_LEASE_ABORTED",
  });
  await person.placements.withWorkspaceExclusion(SESSION_ID, async (assertOwned) => assertOwned());
});

it.each(["reset", "move", "held", "store-busy", "retired-owner"] as const)(
  "requires the same personal owner after restart and a later %s",
  async (boundary) => {
    const f = await createRepositoryPublicationFixture(checkpoint);
    const person = await createPersonalPublicationFixture();
    f.runtime.accountId = personalPublicationAccount.accountId;
    f.runtime.interruptPush = true;
    const selection = { generation: person.generation, account: personalPublicationAccount };
    const request = {
      sessionKey: SESSION_KEY,
      idempotencyKey: "personal",
      selection: {
        source: "personal",
        ...selection,
      },
    };
    const [ok] = await callPersonalPublicationRpc(person, "sessions.github.publish", request);
    expect(ok).toBe(false);
    const original = listRepositoryGitHubPublicationsInDatabase(openOpenClawStateDatabase().db, {
      workspaceId: f.workspace.workspaceId,
    })[0]!;
    const id = original.request_id;
    expect(original.status).toBe("needs_confirmation");
    await f.capture("later unselected change\n", "later");
    const retiredCoordinator = person.coordinator;
    await restartPersonalPublicationFixture(person);
    const preparedStatus = await person.coordinator.preparePersonalStatus(id);
    using _ = { [Symbol.dispose]: () => preparedStatus?.release() };
    const status = (action = person.action) =>
      person.coordinator.personalStatusAsync(action, person.action, id, preparedStatus);
    const receipt = () => readRepositoryGitHubPublication(id);
    const pending = await status();
    expect(pending?.confirmation?.workspaceTree).toBe(f.first.workspaceTree);
    await expect(status({ ...person.action, owner: person.otherOwner })).rejects.toThrow();
    const sessionChanged = {
      result: { status: "failed", code: "session_changed" },
      confirmation: null,
    };
    if (boundary === "move") {
      await f.closeSession("move");
      expect(mocks.loadSession(SESSION_KEY).entry.repositoryWorkspaceId).toBeUndefined();
      expect(await status()).toMatchObject(sessionChanged);
      return;
    }
    if (boundary === "reset") {
      await f.closeSession("reset");
      const response = await callPersonalPublicationRpc(person, "sessions.github.status", {
        sessionKey: SESSION_KEY,
        requestId: id,
      });
      expect(response[1]).toMatchObject(sessionChanged);
    }
    const database = openOpenClawStateDatabase();
    const now = Date.now();
    const holder = { owner: "previous-publication-owner", epoch: now };
    let writer: DatabaseSync | undefined;
    if (boundary === "held") {
      database.db
        .prepare(
          "INSERT INTO state_leases (scope, lease_key, owner, expires_at, heartbeat_at, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
        )
        .run("session-workspace-action", SESSION_ID, holder.owner, now + 60000, now, now, now);
    } else if (boundary === "store-busy") {
      expect(
        database.db
          .prepare("SELECT owner FROM state_leases WHERE scope = ? AND lease_key = ?")
          .all("session-workspace-action", SESSION_ID),
      ).toEqual([]);
      await closeOpenClawAgentDatabasesAsync(root);
      writer = new DatabaseSync(database.path);
      writer.exec("BEGIN IMMEDIATE");
    }
    const confirmation = {
      sessionKey: SESSION_KEY,
      requestId: id,
      ...selection,
      requestDigest: pending!.confirmation!.requestDigest,
    };
    const confirm = () =>
      callPersonalPublicationRpc(person, "sessions.github.confirm", confirmation);
    if (boundary === "retired-owner") {
      const aborted = await callPersonalPublicationRpc(
        { ...person, coordinator: retiredCoordinator },
        "sessions.github.confirm",
        confirmation,
      );
      expect(aborted[0]).toBe(false);
      expect(aborted[2]).toMatchObject({ code: "UNAVAILABLE", retryable: false });
      expect(aborted[2].details.leaseAcquisition).toMatchObject({
        kind: "aborted",
        reason: "caller-signal",
        elapsedMs: expect.any(Number),
      });
      expect(aborted[2].details.leaseAcquisition.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(f.runtime.effects).toEqual(["push"]);
      expect(receipt()?.checkpoint_ref).toBe(original.checkpoint_ref);
    }
    let confirmed = await confirm().finally(() => {
      writer?.exec("ROLLBACK");
      writer?.close();
    });
    if (boundary === "held" || boundary === "store-busy") {
      const held = boundary === "held";
      expect(confirmed[0]).toBe(false);
      expect(confirmed[2]).toMatchObject({
        code: held ? "FORBIDDEN" : "UNAVAILABLE",
        retryable: !held,
      });
      expect(confirmed[2].details.leaseAcquisition).toMatchObject(
        held ? { kind: "held", holder } : { kind: "store-unavailable", reason: "sqlite-busy" },
      );
      if (held) {
        expect(confirmed[2].message).toEqual(
          expect.stringContaining(`${holder.owner} (lease epoch ${holder.epoch})`),
        );
      }
      expect(f.runtime.effects).toEqual(["push"]);
      expect(receipt()).toEqual(original);
      if (held) {
        return;
      }
      confirmed = await confirm();
    }
    if (boundary === "reset") {
      expect(confirmed[0]).toBe(false);
      expect(confirmed[2]).toMatchObject({ code: "FORBIDDEN" });
      expect(f.runtime.effects).toEqual(["push"]);
      return;
    }
    expect(confirmed[0], JSON.stringify(confirmed[2])).toBe(true);
    expect(confirmed[1]).toMatchObject({ status: "published", url });
    expect(receipt()).toMatchObject({
      checkpoint_ref: original.checkpoint_ref,
      pushed_head_commit: f.runtime.head,
    });
    expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it.each(["error", "api"] as const)(
  "retries the same accepted shared checkpoint after a pre-effect %s outage",
  async (kind) => {
    const f = await createRepositoryPublicationFixture(checkpoint);
    const transport = mocks.runCommand.getMockImplementation()!;
    let unavailable = true;
    mocks.runCommand.mockImplementation(async (args: string[], options) => {
      if (unavailable && args[0] === "git" && args.includes("fetch")) {
        if (kind === "error") {
          throw new Error("Temporary fixture outage");
        }
        return {
          ...commandResult("", 1),
          stderr: Buffer.from("private credential output (HTTP 503)"),
        };
      }
      return transport(args, options);
    });
    const failed = await f.publish("retry-original", { title: "Original request" });
    expect(failed).toMatchObject({ status: "failed", code: "unavailable" });
    expect(f.runtime.effects).toEqual([]);
    expect(JSON.stringify(failed)).not.toContain("private credential output");
    const accepted = readRepositoryGitHubPublication(failed.requestId)!;
    expect(accepted.checkpoint_ref).toBe(f.first.ref);
    unavailable = false;
    await expect(f.publish("retry-original", { title: "Different request" })).rejects.toThrow(
      "idempotency key was reused",
    );
    const result = await f.publish("retry-original", { title: "Original request" });
    expect(result).toMatchObject({ status: "published", requestId: failed.requestId, url });
    expect(readRepositoryGitHubPublication(failed.requestId)).toMatchObject({
      request_digest: accepted.request_digest,
      checkpoint_ref: accepted.checkpoint_ref,
      checkpoint_digest: accepted.checkpoint_digest,
      previous_head_commit: accepted.previous_head_commit,
    });
    expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it.each(["same", "moved", "retargeted"])(
  "checks the original head and base after a lost create: %s",
  async (branch) => {
    const f = await createRepositoryPublicationFixture(checkpoint);
    const transport = mocks.runCommand.getMockImplementation()!;
    let outage: "github" | "head" | undefined = "github";
    mocks.runCommand.mockImplementation(async (args: string[], options) => {
      const result = await transport(args, options);
      if (
        f.runtime.pr &&
        ((outage === "github" && (args[0] === "gh" || args.includes("fetch"))) ||
          (outage === "head" && args.includes("ls-remote")))
      ) {
        const reason = args.includes("GET")
          ? "Too Many Requests (HTTP 429)"
          : "Bad Gateway (HTTP 502)";
        return { ...commandResult("", 1), stderr: Buffer.from(reason) };
      }
      return result;
    });

    const first = await f.publish("lost-create");
    const head = f.runtime.head;
    expect(f.runtime.pr?.headSha).toBe(head);
    expect(first.status).toBe("requested");
    await f.coordinator.resumeSessionRequests();
    expect(readRepositoryGitHubPublication(first.requestId)).toMatchObject({
      status: "requested",
      pushed_head_commit: head,
      checkpoint_ref: f.first.ref,
    });

    outage = "head";
    await f.coordinator.resumeSessionRequests();
    expect(readRepositoryGitHubPublication(first.requestId)?.status).toBe("requested");
    outage = undefined;
    if (branch === "moved") {
      f.runtime.head = f.baseCommit;
    } else if (branch === "retargeted") {
      f.runtime.pr!.baseRef = "other-base";
    }
    await f.coordinator.resumeSessionRequests();
    expect(await f.coordinator.readAsync(first.requestId)).toMatchObject(
      branch !== "same"
        ? { status: "failed", code: "push_rejected" }
        : { status: "published", requestId: first.requestId, headCommit: head, url },
    );
    expect(f.runtime.head).toBe(branch === "moved" ? f.baseCommit : head);
    expect(f.runtime.effects).toEqual(["push", "pull_request"]);
  },
);

it("returns the reopened receipt while recovery is publishing its checkpoint", async () => {
  const f = await createRepositoryPublicationFixture(checkpoint);
  const transport = mocks.runCommand.getMockImplementation()!;
  const uploading = createDeferredCore();
  const finishUpload = createDeferredCore();
  let recovery: Promise<void> | undefined;
  let offline = true;
  mocks.runCommand.mockImplementation(async (args: string[], options) => {
    if (args[0] === "git" && args.includes("fetch")) {
      if (offline) {
        throw new Error("Temporary fixture outage");
      }
      if (recovery) {
        uploading.resolve();
        await finishUpload.promise;
      }
    }
    return transport(args, options);
  });
  const first = await f.publish("retry-with-recovery");
  expect(first).toMatchObject({ status: "failed", code: "unavailable" });
  offline = false;
  const readPlacement = f.placements.getAsync.bind(f.placements);
  const placement = vi.spyOn(f.placements, "getAsync").mockImplementation(async (id) => {
    const value = await readPlacement(id);
    if (!recovery && readRepositoryGitHubPublication(first.requestId)?.status === "requested") {
      recovery = f.coordinator.resumeSessionRequests();
      await Promise.race([uploading.promise, recovery]);
    }
    return value;
  });
  try {
    const replay = await f.publish("retry-with-recovery");
    expect(replay.requestId).toBe(first.requestId);
    expect(["requested", "publishing"]).toContain(replay.status);
    expect(recovery).toBeDefined();
    await expect(f.publish("retry-with-recovery", { title: "Different input" })).rejects.toThrow(
      "idempotency key was reused",
    );
  } finally {
    finishUpload.resolve();
    placement.mockRestore();
    await recovery;
  }
  expect(readRepositoryGitHubPublication(first.requestId)).toMatchObject({
    status: "published",
    checkpoint_ref: f.first.ref,
    pull_request_url: url,
  });
  expect(f.runtime.effects).toEqual(["push", "pull_request"]);
});
