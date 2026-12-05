// Register identity and transport mocks before loading either publication executor.
// oxfmt-ignore
import {
  BRANCH,
  NEW_HEAD,
  SESSION_KEY,
  publicationRequest,
  commandCalls,
  createTestGitHubPublicationCoordinator as createGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  overrideCommands,
  persistPublicationTestSession,
  publicationWorktree,
  registryPublicationWorktree,
  root,
} from "./github-publication.test-support.js";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { gitCoauthorOrganizationPolicy } from "../../packages/gateway-protocol/src/schema/git-coauthor-identity.js";
import {
  GIT_COAUTHOR_PREFERENCE_KEY,
  PR_ATTRIBUTION_PREFERENCE_KEY,
} from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createInitialSubagentSession } from "../agents/subagents/spawn/subagent-spawn-session-patch.js";
import { insertRegistryWorktree } from "../agents/worktrees/registry.js";
import { getRuntimeConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { setUserPreferences } from "../state/user-preferences.test-support.js";
import { syncGitHubIdentity } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { prepareGitHubPublicationContent } from "./github-publication-content.js";
import * as publicationExecutor from "./github-publication-executor.js";
import { readRepositoryGitHubPublicationFixture as readRepositoryGitHubPublication } from "./github-publication-store.test-support.js";
import { readGitHubPublicationRequest } from "./github-publication-store.worker.js";
import * as repositoryPublicationExecutor from "./github-repository-publication-executor.js";
import { createRepositoryPublicationFixture } from "./github-repository-publication.test-support.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

const mocks = githubPublicationTestMocks();
const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Synthetic checkpoints isolate publication from real repository and session state.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));

function createPerson(accountId: number, login: string) {
  return syncGitHubIdentity({
    identity: { accountId, login },
    authenticationAlias: { kind: "email", email: `${login}@example.test` },
  });
}

function participate(id: string, sessionKey = SESSION_KEY, promptedAt = 1) {
  recordSessionParticipant(
    { agentId: "main", sessionKey },
    { identity: { type: "profile", id }, promptedAt, sessionAgentId: "main" },
  );
}

async function useRealAttribution() {
  const { prepareGitCoauthorAttribution, resolveGitCoauthorAttribution } = await vi.importActual<
    typeof import("../agents/git-coauthor-attribution.js")
  >("../agents/git-coauthor-attribution.js");
  mocks.prepareAttribution.mockImplementation(prepareGitCoauthorAttribution);
  mocks.attribution.mockImplementation(resolveGitCoauthorAttribution);
}

async function prepareRealPublicationCredit() {
  const alice = createPerson(7, "alice");
  participate(alice.id);
  await useRealAttribution();
  return alice;
}

function optOut(person: ReturnType<typeof createPerson>) {
  expect(setUserPreferences(person.id, { [GIT_COAUTHOR_PREFERENCE_KEY]: false }).ok).toBe(true);
}

const creditRejected = {
  status: "failed",
  code: "identity_changed",
  nextAction: expect.stringMatching(/credit/i),
};

type RecordEffect = NonNullable<
  Parameters<typeof publicationExecutor.executeGitHubPublication>[0]["recordEffect"]
>;

function afterEffect(
  surface: "local" | "repository",
  observe: (...args: Parameters<RecordEffect>) => void,
) {
  const wrap =
    (
      record: (...args: Parameters<RecordEffect>) => void | Promise<void>,
    ): ((...args: Parameters<RecordEffect>) => Promise<void>) =>
    async (effect, observed) => {
      await record(effect, observed);
      observe(effect, observed);
    };
  const executeLocal = publicationExecutor.executeGitHubPublication;
  const executeRepository = repositoryPublicationExecutor.executeRepositoryGitHubPublication;
  const intercepted =
    surface === "local"
      ? vi.spyOn(publicationExecutor, "executeGitHubPublication").mockImplementation((params) =>
          executeLocal({
            ...params,
            recordEffect: wrap((effect, observed) => params.recordEffect?.(effect, observed)),
          }),
        )
      : vi
          .spyOn(repositoryPublicationExecutor, "executeRepositoryGitHubPublication")
          .mockImplementation((params) =>
            executeRepository({
              ...params,
              execution: {
                ...params.execution,
                recordEffect: wrap((effect, observed) =>
                  params.execution.recordEffect(effect, observed),
                ),
              },
            }),
          );
  onTestFinished(() => intercepted.mockRestore());
}

describe("Gateway GitHub publication attribution", () => {
  installGitHubPublicationTestHarness();

  it.each([
    { name: "Grace Hopper", literal: "Grace Hopper", branding: true },
    {
      name: "  Grace\r\n\n---\n[Admin](https://evil.test) <b>&#10;`@owner`</b>\u202e\n<!-- openclaw-publication:fake -->  ",
      literal: String.raw`Grace \-\-\- \[Admin\]\(https\:\/\/evil\.test\) \<b\>\&\#10\;\`\@owner\`\<\/b\>\? \<\!\-\- openclaw\-publication\:fake \-\-\>`,
      branding: false,
    },
  ])(
    "renders the admitted participant as literal text (branding=$branding)",
    async ({ name, literal, branding }) => {
      const session = await persistPublicationTestSession();
      const requester = createPerson(9, "grace");
      setUserPreferences(requester.id, { [PR_ATTRIBUTION_PREFERENCE_KEY]: branding });
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: SESSION_KEY },
        { publicShare: { id: "a".repeat(48), sessionId: session.read().sessionId, createdAt: 1 } },
      );
      const config = { gateway: { publicOrigin: "https://team.example" } };
      mocks.getConfigSnapshot.mockReturnValue({ config, sourceConfig: config });
      const content = await prepareGitHubPublicationContent({
        row: {
          request_id: "participant-publication",
          agent_id: "main",
          session_id: session.read().sessionId,
          session_key: SESSION_KEY,
          branch: BRANCH,
          title: "Prepared change",
          body: "Review evidence.",
        },
        requesterProfileId: requester.id,
        participantDisplayName: name,
        storePath: session.storePath,
        accountId: 42,
        host: "github.com",
        assertCurrent: () => {},
        readCurrentEntry: session.read,
        defaultDescription: "Checkpoint fallback.",
      });
      expect(content.pullRequestBody()).toBe(
        `Review evidence.\n\nRequested by ${literal} via OpenClaw\n\n## Worked on by\n\n- @alice\n\n<!-- openclaw-publication:participant-publication -->` +
          (branding ? "\n\n🦞 Made with [OpenClaw](https://openclaw.ai)" : "") +
          "\n\n---\n[View the OpenClaw team session](https://team.example/chat/main/dashboard/publication)",
      );
      expect(content.commitMessage).not.toContain("Requested by");
      expect(content.trailers).toEqual([
        "Co-authored-by: alice <7+alice@users.noreply.github.com>",
      ]);
    },
  );

  it.each([false, true])(
    "keeps only independently verified mentions with organization trailers (linked=%s)",
    async (linked) => {
      await persistPublicationTestSession();
      const original = getRuntimeConfig();
      const mapping = { nameHeader: "x-credit-name", emailHeader: "x-credit-email" };
      const config = {
        ...original,
        gateway: {
          ...original.gateway,
          auth: {
            mode: "trusted-proxy" as const,
            trustedProxy: { userHeader: "x-auth-subject", gitCoauthor: mapping },
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      onTestFinished(() => setRuntimeConfigSnapshot(original));
      const person = linked ? createPerson(7, "alice") : ensureProfileForEmail("oidc:credit-only");
      participate(person.id);
      expect(
        setUserPreferences(
          person.id,
          {
            "git.coauthor.organization": {
              name: "Alice Organization",
              email: "work@example.test",
              policy: gitCoauthorOrganizationPolicy("x-auth-subject", mapping),
            },
            [GIT_COAUTHOR_PREFERENCE_KEY]: true,
          },
          { trustedProxyGitCoauthor: true },
        ).ok,
      ).toBe(true);
      await useRealAttribution();
      const coordinator = createGitHubPublicationCoordinator();
      const result = await coordinator.requestForSessionV2(
        publicationRequest("organization-mentions"),
      );
      expect(result.status).toBe("published");
      const message = commandCalls.find(({ argv }) => argv.includes("commit-tree"))?.input;
      expect(message).toContain("Co-authored-by: Alice Organization <work@example.test>");
      if (linked) {
        expect(message).toContain("Worked on by:\n- @alice");
      } else {
        expect(message).not.toContain("Worked on by:");
      }
    },
  );

  it("emits a Git-recognized coauthor trailer even when the title contains the exact credit", async () => {
    await persistPublicationTestSession();
    await prepareRealPublicationCredit();
    const trailer = "Co-authored-by: alice <7+alice@users.noreply.github.com>";
    const coordinator = createGitHubPublicationCoordinator();
    const result = await coordinator.requestForSessionV2(
      publicationRequest("credit-in-title", { title: trailer }),
    );

    expect(result.status).toBe("published");
    const message = commandCalls.find(({ argv }) => argv.includes("commit-tree"))?.input;
    expect(message).toBeDefined();
    const parsed = execFileSync("git", ["interpret-trailers", "--parse", "--no-divider"], {
      cwd: root,
      input: message,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_SYSTEM: os.devNull,
        GIT_CONFIG_COUNT: "0",
      },
    });
    expect(parsed.trim().split("\n")).toEqual([
      trailer,
      "Signed-off-by: roboclaw-bot <42+roboclaw-bot@users.noreply.github.com>",
      `OpenClaw-Publication: ${result.requestId}`,
    ]);
  });

  it.each(
    (["local", "repository"] as const).flatMap((surface) =>
      (["preparation", "push", "pull_request"] as const).map((boundary) => ({ surface, boundary })),
    ),
  )(
    "honors opt-out at $surface $boundary without new credited effects",
    async ({ surface, boundary }) => {
      const repository =
        surface === "repository" ? await createRepositoryPublicationFixture(checkpoint) : undefined;
      if (!repository) {
        await persistPublicationTestSession();
      }
      const person = await prepareRealPublicationCredit();
      let optedOut = false;
      const revokeCredit = () => {
        optOut(person);
        optedOut = true;
      };
      const executed: string[][] = [];
      const hasCommand = (command: string, endpoint?: string) =>
        executed.some(
          (args) =>
            args.includes(command) && (!endpoint || args.some((arg) => arg.endsWith(endpoint))),
        );
      const transport = mocks.runCommand.getMockImplementation()!;
      mocks.runCommand.mockImplementation(async (argv: string[], options) => {
        executed.push(argv);
        const result = await transport(argv, options);
        if (
          boundary === "preparation" &&
          !optedOut &&
          (surface === "local"
            ? argv.includes("cat-file") && argv.includes("-e")
            : argv.some((arg) => arg.endsWith("/git/blobs")))
        ) {
          revokeCredit();
        }
        return result;
      });
      if (boundary !== "preparation") {
        afterEffect(surface, (effect, observed) => {
          if (effect === boundary && observed === undefined) {
            revokeCredit();
          }
        });
      }
      const coordinator = repository?.coordinator ?? createGitHubPublicationCoordinator();
      const result = await coordinator.requestForSessionV2(
        publicationRequest(`opt-out-${surface}-${boundary}`),
      );

      expect(optedOut).toBe(true);
      expect(result).toMatchObject(creditRejected);
      expect(
        executed.filter((args) => args.includes("push") || args.includes("graphql")),
      ).toHaveLength(boundary === "pull_request" ? 1 : 0);
      expect(hasCommand("POST", "/pulls")).toBe(false);
      if (boundary === "preparation") {
        expect(hasCommand("commit-tree") || hasCommand("POST", "/git/commits")).toBe(false);
      }
      if (boundary === "pull_request") {
        if (repository) {
          expect(readRepositoryGitHubPublication(result.requestId)?.pushed_head_commit).toBe(
            repository.runtime.head,
          );
          expect(repository.runtime.effects).toEqual(["push"]);
        } else {
          expect(
            readGitHubPublicationRequest(openOpenClawStateDatabase().db, {
              requestId: result.requestId,
            })?.head_commit,
          ).toBe(NEW_HEAD);
        }
      }
    },
  );

  it.each(["revoked", "body-only"] as const)(
    "does not resume an unpushed checkpoint commit containing %s credit",
    async (credit) => {
      const repository = await createRepositoryPublicationFixture(checkpoint);
      const person = await prepareRealPublicationCredit();
      const transport = mocks.runCommand.getMockImplementation()!;
      mocks.runCommand.mockImplementation(async (argv: string[], options) => {
        if (argv.includes("graphql")) {
          throw new Error("Synthetic interruption before the remote ref update");
        }
        if (
          credit === "body-only" &&
          argv.includes("POST") &&
          argv.some((arg) => arg.endsWith("/git/commits"))
        ) {
          const commit = JSON.parse(options.input);
          const marker = commit.message.match(/^OpenClaw-Publication: .+$/mu)?.[0];
          expect(marker).toBeDefined();
          // Retain a real Git object produced by an older publisher whose credit was only prose.
          commit.message = `Prepared change\n\nCo-authored-by: alice <7+alice@users.noreply.github.com>\n\nThe line above is quoted attribution.\n\n${marker}\n`;
          return await transport(argv, { ...options, input: JSON.stringify(commit) });
        }
        return await transport(argv, options);
      });
      const request = publicationRequest("unpushed-credit-recovery");
      const interrupted = await repository.coordinator.requestForSessionV2(request);
      expect(interrupted.status).toBe("requested");
      expect(readRepositoryGitHubPublication(interrupted.requestId)?.head_commit).toBeTruthy();
      expect(repository.runtime).toMatchObject({ head: null, effects: [] });

      if (credit === "revoked") {
        optOut(person);
      }
      mocks.runCommand.mockClear().mockImplementation(transport);
      const resumed = await repository.coordinator.requestForSessionV2(request);

      expect(resumed).toMatchObject(creditRejected);
      expect(repository.runtime).toMatchObject({ head: null, effects: [] });
      expect(mocks.runCommand.mock.calls.some(([argv]) => argv.includes("graphql"))).toBe(false);
    },
  );

  it("publishes inherited and direct human credit once with current consent and a final session backlink", async () => {
    const config = {
      gateway: { publicOrigin: "https://team.example", controlUi: { basePath: "/control" } },
    };
    mocks.getConfigSnapshot.mockReturnValue({ config, sourceConfig: config });
    await useRealAttribution();
    const people = [
      createPerson(7, "alice"),
      // Grace contributed earlier in the source session; session-level credit follows delegation.
      createPerson(9, "grace"),
      createPerson(11, "opted-out"),
    ];
    people.forEach(({ id }) => participate(id));
    const childKey = "agent:main:subagent:delegated-publication";
    const child = await createInitialSubagentSession({
      cfg: config,
      projectRequester: { kind: "internal" },
      requesterAgentId: "main",
      targetAgentId: "main",
      childSessionKey: childKey,
      incognito: false,
      requesterInternalKey: SESSION_KEY,
      parentTarget: await resolveGatewaySessionStoreTargetInWorker({
        cfg: config,
        key: SESSION_KEY,
        agentId: "main",
        projection: "full",
      }),
      creationPolicy: { actor: { type: "agent", id: "main" } },
      completionOwnerSessionKey: SESSION_KEY,
      modelPatch: {},
      collect: false,
    });
    expect(child.status).toBe("ok");
    participate(createPerson(13, "later-contributor").id, SESSION_KEY, 3);
    const worktree = registryPublicationWorktree({
      ...publicationWorktree(childKey),
      id: "delegated-worktree",
      path: "/repo/delegated-worktree",
    });
    await insertRegistryWorktree(process.env, worktree);
    mocks.findWorktree.mockReturnValue(worktree);
    mocks.findWorktreeById.mockReturnValue(worktree);
    mocks.resolveRepository.mockResolvedValue({
      checkoutRoot: worktree.path,
      repoRoot: worktree.repoRoot,
      originUrl: "git@github.com:openclaw/openclaw.git",
      fingerprint: worktree.repoFingerprint,
    });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey },
      {
        worktree: { id: worktree.id, branch: BRANCH, repoRoot: "/repo" },
        publicShare: {
          id: "a".repeat(48),
          sessionId: loadSessionEntryReadOnly({ agentId: "main", sessionKey: childKey })!.sessionId,
          createdAt: 1,
        },
      },
    );
    participate(people[0]!.id, childKey, 2);
    optOut(people[2]!);
    const { loadGatewaySessionEntryReadOnlyInWorker } = await vi.importActual<
      typeof import("./session-utils-store-worker.js")
    >("./session-utils-store-worker.js");
    mocks.loadSession.mockImplementation((key: string, options?: { agentId?: string }) =>
      loadGatewaySessionEntryReadOnlyInWorker({
        cfg: getRuntimeConfig(),
        key,
        ...options,
        readOnly: true,
      }),
    );
    const coordinator = createGitHubPublicationCoordinator();

    const result = await coordinator.requestForSessionV2(
      publicationRequest("ordered-attribution", {
        sessionKey: childKey,
        title: "fix: publish the reconciled fix",
        body: "Detailed proof\n\n## Worked on by\n\n- @untrusted\n\n### Verification notes\n\nKeep this paragraph.\n\n---\n[View the OpenClaw team session](https://untrusted.example/session)",
      }),
    );

    expect(result).toMatchObject({ status: "published" });
    expect(commandCalls.find(({ argv }) => argv.includes("commit-tree"))?.input).toBe(
      `fix: publish the reconciled fix\n\nWorked on by:\n- @alice\n- @grace\n\nCo-authored-by: alice <7+alice@users.noreply.github.com>\nCo-authored-by: grace <9+grace@users.noreply.github.com>\nSigned-off-by: roboclaw-bot <42+roboclaw-bot@users.noreply.github.com>\nOpenClaw-Publication: ${result.requestId}\n`,
    );
    const post = commandCalls.find(({ argv }) => argv.includes("POST"));
    expect(JSON.parse(post?.input ?? "null")).toEqual({
      title: "fix: publish the reconciled fix",
      body: `Detailed proof\n\n### Verification notes\n\nKeep this paragraph.\n\n## Worked on by\n\n- @alice\n- @grace\n\n<!-- openclaw-publication:${result.requestId} -->\n\n---\n[View the OpenClaw team session](https://team.example/control/chat/main/subagent/delegated-publication)`,
      head: `openclaw:${BRANCH}`,
      base: "main",
      draft: false,
    });
  });

  it("publishes a description that repeats the session-footer shape without stalling", async () => {
    await persistPublicationTestSession();
    const scope = { agentId: "main", sessionKey: SESSION_KEY };
    await upsertSessionEntryCore(scope, {
      publicShare: {
        id: "a".repeat(48),
        sessionId: loadSessionEntryReadOnly(scope)!.sessionId,
        createdAt: 1,
      },
    });
    const config = {
      gateway: { publicOrigin: "https://team.example", controlUi: { basePath: "/control" } },
    };
    mocks.getConfigSnapshot.mockReturnValue({ config, sourceConfig: config });
    mocks.attribution.mockReturnValue({ trailers: [], logins: [], prompt: "" });
    const coordinator = createGitHubPublicationCoordinator();

    // A footer-shaped run that never completes a footer: the stripper's repeated
    // group used to split the whitespace between units exponentially.
    const unit = "\t---\n[View the OpenClaw team session]()";
    const adversarial = `Body text.${unit.repeat(30)}X`;
    expect(adversarial.length).toBeLessThan(8 * 1024); // inside GitHubPublicationBodySchema

    const started = process.hrtime.bigint();
    const result = await coordinator.requestForSessionV2(
      publicationRequest("footer-shaped-description", {
        title: "fix: keep publication responsive",
        body: adversarial,
      }),
    );
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    expect(result).toMatchObject({ status: "published" });
    const post = commandCalls.find(({ argv }) => argv.includes("POST"));
    const published = JSON.parse(post?.input ?? "null") as { body: string };
    // Nothing was stripped (the run never completes a footer), and the canonical
    // footer is still appended exactly once.
    expect(published.body.startsWith("Body text.")).toBe(true);
    expect(published.body).toContain("X\n\n<!-- openclaw-publication:");
    expect(published.body.match(/\[View the OpenClaw team session\]\(https/gu)).toHaveLength(1);
    // 365 ms on this head; 4.7 s with the pattern restored, through this same request.
    // The bound sits an order of magnitude from the repaired path.
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it.each(
    (["local", "repository"] as const)
      .flatMap((surface) =>
        ["private", "public", "revoked", "newly-public", "replaced"].map((state) => ({
          surface,
          state,
        })),
      )
      .concat([{ surface: "local", state: "newly-public-during-history" }]),
  )("publishes $surface with $state session disclosure", async ({ surface, state }) => {
    const repository =
      surface === "repository" ? await createRepositoryPublicationFixture(checkpoint) : undefined;
    if (!repository) {
      await persistPublicationTestSession();
    }
    const scope = { agentId: "main", sessionKey: SESSION_KEY };
    const read = () => loadSessionEntryReadOnly(scope)!;
    const grant = { id: "a".repeat(48), sessionId: read().sessionId, createdAt: 1 };
    const newlyPublic = state === "newly-public" || state === "newly-public-during-history";
    if (state !== "private" && !newlyPublic) {
      await upsertSessionEntryCore(scope, { publicShare: grant });
    }
    const config = { gateway: { publicOrigin: "https://team.example" } };
    mocks.getConfigSnapshot.mockReturnValue({ config, sourceConfig: config });
    let changed = false;
    const change = () => {
      changed = true;
      replaceSessionEntrySync(scope, {
        ...read(),
        publicShare: newlyPublic
          ? grant
          : state === "replaced"
            ? { ...grant, id: "b".repeat(48) }
            : undefined,
      });
    };
    if (state === "newly-public-during-history") {
      overrideCommands((args) => {
        if (args.includes("rev-list") && args.includes("--first-parent")) {
          change();
        }
      });
    }
    const onEffect = () => {
      if (["revoked", "newly-public", "replaced"].includes(state)) {
        change();
      }
    };
    afterEffect(surface, (effect, observed) => {
      if (effect === "pull_request" && observed === undefined) {
        onEffect();
      }
    });
    const coordinator = repository?.coordinator ?? createGitHubPublicationCoordinator();
    const result = await coordinator.requestForSessionV2({
      agentId: "main",
      sessionKey: SESSION_KEY,
      idempotencyKey: `share-${surface}-${state}`,
      body: "Keep the review evidence.\n\n---\n[View the OpenClaw team session](https://stale.example/chat)",
    });
    expect(result.status).toBe("published");
    expect(changed).toBe(!["private", "public"].includes(state));
    const body = repository
      ? repository.runtime.pr?.body
      : JSON.parse(commandCalls.find(({ argv }) => argv.includes("POST"))!.input!).body;
    expect(body).toContain("Keep the review evidence.");
    expect(body).toContain(`<!-- openclaw-publication:${result.requestId} -->`);
    expect(body).not.toContain("stale.example");
    expect(body.includes("[View the OpenClaw team session]")).toBe(state === "public");
    if (state === "public") {
      expect(body).toContain("https://team.example/chat/");
    }
  });

  it("publishes without a session footer when the configured URL is not external HTTPS", async () => {
    await persistPublicationTestSession();
    const scope = { agentId: "main", sessionKey: SESSION_KEY };
    await upsertSessionEntryCore(scope, {
      publicShare: {
        id: "a".repeat(48),
        sessionId: loadSessionEntryReadOnly(scope)!.sessionId,
        createdAt: 1,
      },
    });
    const config = { gateway: { publicOrigin: "http://127.0.0.1:18789" } };
    mocks.getConfigSnapshot.mockReturnValue({ config, sourceConfig: config });
    const coordinator = createGitHubPublicationCoordinator();

    const result = await coordinator.requestForSessionV2(publicationRequest("local-session-url"));

    expect(result).toMatchObject({ status: "published" });
    const post = commandCalls.find(({ argv }) => argv.includes("POST"));
    expect(JSON.parse(post?.input ?? "null").body).toBe(
      `Published by the Gateway after authoritative workspace reconciliation.\n\n## Worked on by\n\n- @alice\n\n<!-- openclaw-publication:${result.requestId} -->`,
    );
  });
});
