// oxfmt-ignore
import { accessor, agentResult, createFixture } from "./service.pr-automation.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { commandResult } from "../agents/github-identity.test-support.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import {
  git,
  materializeManagedWorktreeFixture,
} from "../agents/worktrees/service.test-support.js";
import { runPublicationCommand } from "../gateway/github-publication-git-transport.js";
import { createGitHubPublicationCoordinator } from "../gateway/github-publication.js";
import { stateDir } from "../gateway/server-methods/requester-cron-authority.test-support.js";
import { createWorkerSessionPlacementStore } from "../gateway/worker-environments/placement-store.js";
import { readScheduledToolTargets } from "./execution-context-registry.js";
import { runEmbeddedAgentMock } from "./isolated-agent/run.test-harness.js";

const localCommand = runPublicationCommand;

it.each(["save", "enable"])(
  "CLI %s survives reload and its unattended child publishes, inspects, edits, and publishes two fixes",
  async (authorization) => {
    await using fixture = await createFixture(
      "autoMerge",
      true,
      true,
      true,
      "Maintain the published change",
      undefined,
      "https://github.com/fixture-org/fixture-repo.git",
    );
    fixture.useWallClock();
    const client = fixture.rpc("cron.update", {}).client;
    client.connect.client.id = "cli";
    client.connect.client.mode = "cli";
    client.connect.scopes = ["operator.write"];
    delete client.internal?.authenticatedControlUi;
    await fixture.execution.update(fixture.selected.id, {
      sessionTarget: "current",
      ...(authorization === "save" ? { enabled: true } : {}),
    });
    expect(fixture.execution.getJob(fixture.selected.id)?.operatorSource).toBeUndefined();
    expect(
      await fixture.requestFromUi("cron.update", {
        id: fixture.selected.id,
        patch:
          authorization === "enable"
            ? { enabled: true }
            : { description: "Authorize unattended maintenance" },
      }),
    ).toMatchObject({ ok: true });
    const captured = fixture.execution.getJob(fixture.selected.id)?.operatorSource;
    expect(captured?.source.snapshot.scopes).toEqual(["operator.write"]);
    await fixture.reload();
    expect(fixture.execution.getJob(fixture.selected.id)?.operatorSource).toEqual(captured);
    fixture.creator.context.githubPublicationService = createGitHubPublicationCoordinator({
      placements: createWorkerSessionPlacementStore(),
      getCommittedRuntimeConfig: fixture.creator.context.getRuntimeConfig,
    });

    const bare = path.join(path.dirname(fixture.repoRoot), "remote.git");
    const base = await git(bare, "rev-parse", "main");
    const nativeRead = expectDefined(fixture.nativeRead.getMockImplementation(), "native reads");
    const command = expectDefined(fixture.commands.getMockImplementation(), "local commands");
    fixture.nativeRead.mockImplementation(localCommand);
    let created = false;
    let creates = 0;
    let edits = 0;
    let branch = "";
    const pushed: string[] = [];
    fixture.commands.mockImplementation(async (argv, options) => {
      if (argv[0] === "git") {
        const transport =
          argv.includes("push") || argv.includes("ls-remote") || argv.includes("fetch");
        if (transport) {
          expect(options?.env?.GIT_ALLOW_PROTOCOL).toBe("https");
        }
        const result = await command(
          transport
            ? argv.map((arg) =>
                arg === "https://github.com/fixture-org/fixture-repo.git" ? bare : arg,
              )
            : argv,
          transport
            ? { ...options, env: { ...options?.env, GIT_ALLOW_PROTOCOL: "file" } }
            : options,
        );
        if (argv.includes("push") && result.code === 0) {
          branch = expectDefined(argv.at(-1)?.split(":refs/heads/")[1], "published branch");
          fixture.pr.head.ref = branch;
          fixture.pr.head.sha = await git(bare, "rev-parse", `refs/heads/${branch}`);
          pushed.push(fixture.pr.head.sha);
        }
        return result;
      }
      const endpoint = argv.find((arg) => arg.startsWith("repos/"));
      const input = options?.input;
      if (endpoint === "repos/fixture-org/fixture-repo") {
        return commandResult(JSON.stringify(fixture.repository));
      }
      if (
        endpoint === `repos/fixture-org/fixture-repo/branches/${encodeURIComponent(branch)}` &&
        argv.includes("GET")
      ) {
        return commandResult(
          JSON.stringify({
            name: branch,
            commit: { sha: await git(bare, "rev-parse", `refs/heads/${branch}`) },
            protected: false,
          }),
        );
      }
      if (endpoint?.endsWith("/git/ref/heads/main")) {
        return commandResult(JSON.stringify({ ref: "refs/heads/main", sha: base }));
      }
      if (endpoint?.includes("/pulls?head=")) {
        return commandResult(JSON.stringify(created ? [fixture.pr] : []));
      }
      if (endpoint === "repos/fixture-org/fixture-repo/pulls" && argv.includes("POST")) {
        const body = asRecord(JSON.parse(input?.toString() ?? "{}"));
        creates++;
        created = true;
        fixture.pr.title = String(body.title);
        fixture.pr.body = String(body.body);
        return commandResult(JSON.stringify(fixture.pr));
      }
      if (endpoint?.endsWith("/pulls/41") && argv.includes("PATCH")) {
        const body = asRecord(JSON.parse(input?.toString() ?? "{}"));
        edits++;
        fixture.pr.body = String(body.body);
        return commandResult(JSON.stringify(fixture.pr));
      }
      if (endpoint?.endsWith("/pulls/41") && argv.includes("--jq")) {
        return commandResult(
          JSON.stringify({
            url: fixture.pr.html_url,
            userId: 42,
            state: "open",
            body: fixture.pr.body,
            headSha: fixture.pr.head.sha,
            headRef: branch,
            baseRef: "main",
            headRepository: fixture.repository.full_name,
            headRepositoryId: 10,
            baseRepository: fixture.repository.full_name,
            baseRepositoryId: 10,
          }),
        );
      }
      return nativeRead(argv, {
        input: typeof input === "string" || input === undefined ? input : Buffer.from(input),
      });
    });

    runEmbeddedAgentMock.mockImplementation((params) =>
      fixture.modelTools(params, async ({ publication, admitted }) => {
        const sessionKey = expectDefined(params.sessionKey, "scheduled child");
        expect(sessionKey).not.toBe(fixture.sessionRef.sessionKey);
        const entry = expectDefined(
          accessor.loadSessionEntry({ sessionKey }),
          "scheduled child row",
        );
        expect(readScheduledToolTargets(admitted)).toMatchObject({
          placement: "child",
          boardSessionKey: fixture.sessionRef.sessionKey,
        });
        const repository = await managedWorktrees.resolveRepositoryIdentity(fixture.repoRoot);
        const worktree = await materializeManagedWorktreeFixture({
          env: process.env,
          repoRoot: fixture.repoRoot,
          repoFingerprint: repository.fingerprint,
          stateDir,
          name: "publication",
          ownerKind: "session",
          ownerId: sessionKey,
          now: Date.now(),
        });
        branch = worktree.branch;
        fixture.pr.head.ref = branch;
        await accessor.upsertSessionEntryCore(
          { sessionKey },
          {
            worktree: {
              id: worktree.id,
              branch,
              repoRoot: worktree.repoRoot,
              canonicalWorkspaceDir: worktree.path,
            },
          },
        );
        const invoke = async (id: string, args: Record<string, unknown>) =>
          asRecord((await publication.execute(id, args)).details);
        await fs.writeFile(path.join(worktree.path, "change.txt"), "initial change\n");
        const initial = await invoke("initial", {
          action: "publish",
          title: "Scheduled repair",
          body: "Initial repair.",
        });
        expect(initial).toMatchObject({ status: "published", url: fixture.pr.html_url });
        expect(typeof initial.requestId).toBe("string");
        const marker = `<!-- openclaw-publication:${String(initial.requestId)} -->`;
        expect(fixture.pr.body).toContain(marker);
        expect(await git(bare, "show", `${fixture.pr.head.sha}:change.txt`)).toBe("initial change");
        expect(
          await invoke("inspect", { action: "inspect_pr", pullRequestUrl: fixture.pr.html_url }),
        ).toMatchObject({ url: fixture.pr.html_url });
        for (const fix of [1, 2]) {
          await fs.writeFile(path.join(worktree.path, "change.txt"), `fix ${fix}\n`);
          const published = await invoke(`fix-${fix}`, {
            action: "publish",
            pullRequestUrl: fixture.pr.html_url,
          });
          expect(published).toMatchObject({ status: "published", url: fixture.pr.html_url });
          expect(await git(bare, "show", `${fixture.pr.head.sha}:change.txt`)).toBe(`fix ${fix}`);
          const metadata = await invoke(`read-${fix}`, {
            action: "edit",
            pullRequestUrl: fixture.pr.html_url,
          });
          const body = `${String(metadata.body)}\n\nVerified fix ${fix}.`;
          await invoke(`body-${fix}`, {
            action: "edit",
            pullRequestUrl: fixture.pr.html_url,
            expectedHeadCommit: fixture.pr.head.sha,
            expectedBody: metadata.body,
            body,
          });
          expect(fixture.pr.body).toBe(body);
          expect(fixture.pr.body).toContain(marker);
          expect(fixture.pr.body.match(/<!-- openclaw-publication:/gu)).toHaveLength(1);
        }
        expect(entry.sessionId).toBe(params.sessionId);
        return agentResult();
      }),
    );
    const event = await fixture.tick();
    expect(event, JSON.stringify(event)).toMatchObject({ status: "ok" });
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(creates).toBe(1);
    expect(edits).toBe(2);
    expect(new Set(pushed).size).toBe(3);
  },
);
