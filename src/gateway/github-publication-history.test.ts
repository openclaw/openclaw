import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as operationAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  publicationPullRequestResponse,
  readPublicationCommit,
} from "./github-publication-git.test-support.js";
import {
  BRANCH,
  SESSION_KEY,
  commandResult,
  createRealPublicationWorkspace,
  createTestGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  overrideCommands as interceptCommand,
  root,
} from "./github-publication.test-support.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const mocks = githubPublicationTestMocks();
const url = "https://github.com/openclaw/openclaw/pull/125200";
const human = "Co-authored-by: alice <7+alice@users.noreply.github.com>";
const marker = "OpenClaw-Publication: previous-writer";
const publisher = "roboclaw-bot <42+roboclaw-bot@users.noreply.github.com>";
let f: Awaited<ReturnType<typeof historyFixture>>;

async function historyFixture() {
  const workspace = await createRealPublicationWorkspace();
  const { git, cwd } = workspace;
  const gitResult = async (...args: string[]) => commandResult(await git(...args));
  const remote = path.join(root, "remote.git");
  const remoteGit = git.bind(undefined, "-C", remote);
  await git("init", "--bare", remote);
  await remoteGit("config", "uploadpack.allowFilter", "true");
  const fallback = mocks.runCommand.getMockImplementation()!;
  const calls: string[][] = [];
  let published = false;
  let pushStatus = "";
  const pr = {
    url,
    userId: 42,
    state: "open",
    body: "",
    headSha: "",
    headRef: BRANCH,
    baseRef: "main",
  };
  const remoteHead = async () =>
    (await git("ls-remote", "--refs", remote, `refs/heads/${BRANCH}`)).split(/\s+/u)[0] ?? "";
  mocks.runCommand.mockImplementation(
    async (argv: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string }) => {
      calls.push(argv);
      if (argv.includes("ls-remote")) {
        return gitResult("ls-remote", "--refs", remote, argv.at(-1)!);
      }
      if (argv.includes("fetch")) {
        const remoteIndex = argv.indexOf("--") + 1;
        return gitResult(
          ...argv
            .slice(1)
            .map((arg, index) => (index + 1 === remoteIndex ? pathToFileURL(remote).href : arg)),
        );
      }
      if (argv.includes("push")) {
        const remoteIndex = argv.indexOf("--") + 1;
        const result = await workspace.local(
          argv.map((arg, i) => (i === remoteIndex ? remote : arg)),
        );
        pushStatus = result.stdout.toString("utf8");
        if (published && result.code === 0) {
          pr.headSha = await remoteHead();
        }
        return result;
      }
      if (argv.some((arg) => arg.includes("pulls?head="))) {
        return commandResult(JSON.stringify(published ? [publicationPullRequestResponse(pr)] : []));
      }
      const commit = argv.find((arg) => arg.startsWith("repos/openclaw/openclaw/git/commits/"));
      if (commit) {
        try {
          return commandResult(
            JSON.stringify(await readPublicationCommit(remoteGit, commit.split("/").at(-1)!)),
          );
        } catch {
          return commandResult("", 1);
        }
      }
      if (argv.includes("GET") && argv.includes("repos/openclaw/openclaw/pulls/125200")) {
        return commandResult(JSON.stringify(publicationPullRequestResponse(pr)));
      }
      if (argv.includes("POST")) {
        const body = JSON.parse(options!.input!);
        Object.assign(pr, { body: body.body, headSha: await remoteHead() });
        published = true;
        return commandResult(JSON.stringify({ html_url: url }));
      }
      return await fallback(argv, options);
    },
  );
  const coordinator = createTestGitHubPublicationCoordinator({
    placements: createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
  });
  const publish = (idempotencyKey: string, draft?: boolean) =>
    coordinator.requestForSessionV2({
      agentId: "main",
      sessionKey: SESSION_KEY,
      idempotencyKey,
      ...(draft !== undefined ? { draft } : {}),
    });
  const state = async () => ({
    head: await git("rev-parse", "HEAD"),
    index: await fs.readFile(path.join(cwd, ".git", "index")),
    file: await fs.readFile(path.join(cwd, "artifact.txt"), "utf8"),
    remote: await remoteHead(),
  });
  const commit = async (message: string, parent?: string) =>
    git(
      "commit-tree",
      await git("rev-parse", "HEAD^{tree}"),
      ...(parent ? ["-p", parent] : []),
      "-m",
      message,
    );
  const publishMessage = async (message: string) => {
    const parent = await git("rev-parse", "HEAD");
    const head = await commit(message, parent);
    await git("update-ref", `refs/heads/${BRANCH}`, head, parent);
    await git("push", remote, `${head}:refs/heads/${BRANCH}`);
    pr.headSha = head;
    return head;
  };
  const unchanged = async (operation: () => Promise<unknown>) => {
    const before = await state();
    calls.length = 0;
    await operation();
    expect(await state()).toEqual(before);
    expect(
      calls.filter((args) =>
        args.some((arg) => ["commit-tree", "update-ref", "push", "POST"].includes(arg)),
      ),
    ).toEqual([]);
  };
  return {
    ...workspace,
    coordinator,
    calls,
    pr,
    publish,
    state,
    remote,
    remoteHead,
    get pushStatus() {
      return pushStatus;
    },
    commit,
    publishMessage,
    commitFacts: async () => ({
      parent: await git("rev-parse", "HEAD^"),
      tree: await git("rev-parse", "HEAD^{tree}"),
    }),
    head: (ref = "HEAD") => git("rev-parse", ref),
    message: (ref = "HEAD") => git("show", "-s", "--format=%B", ref),
    write: (text: string) => fs.writeFile(path.join(cwd, "artifact.txt"), text),
    published: async (key: string, expected: Record<string, unknown> = {}) => {
      const result = await publish(key);
      expect(result).toMatchObject({ status: "published", url, ...expected });
      return result;
    },
    unchanged,
    rejected: (key: string, code: string, action: string) =>
      unchanged(async () => {
        expect(await publish(key)).toMatchObject({
          status: "failed",
          code,
          nextAction: expect.stringContaining(action),
        });
      }),
    parsed: async () => {
      const file = path.join(root, "commit-message.txt");
      await fs.writeFile(file, await git("show", "-s", "--format=%B", "HEAD"));
      return await git("interpret-trailers", "--no-divider", "--parse", file);
    },
  };
}

describe("GitHub publication branch history", () => {
  installGitHubPublicationTestHarness();
  beforeEach(async () => {
    f = await historyFixture();
  });

  it.each(["rev-list", "show"] as const)(
    "stops before publishing when first-commit %s cleanup is uncertain",
    async (stage) => {
      const oid = await f.head();
      let injected = false;
      interceptCommand((args) => {
        if (args.includes("rev-list") && args.includes("--first-parent")) {
          if (stage === "show") {
            return commandResult(oid);
          }
        } else if (
          stage !== "show" ||
          !args.some((arg) => arg.startsWith("--format=%s%x00%b%x00%(trailers)"))
        ) {
          return undefined;
        }
        injected = true;
        return {
          ...commandResult(stage === "rev-list" ? oid : "Subject\0Body\0"),
          error: new CommandProcessCleanupError(),
        };
      });
      const result = await f.publish(`cleanup-uncertain-${stage}`);
      expect(injected).toBe(true);
      expect(
        f.calls.filter((args) =>
          args.some((arg) => ["push", "POST", "PATCH", "graphql"].includes(arg)),
        ),
      ).toEqual([]);
      expect(result).toMatchObject({ status: "failed" });
    },
  );

  it.each([0, 128])(
    "uses the branch fallback when the first-commit list is empty (exit %i)",
    async (code) => {
      let created: { title: string; body: string } | undefined;
      interceptCommand((args, input) => {
        if (args.includes("rev-list") && args.includes("--first-parent")) {
          return commandResult("", code);
        }
        if (args.includes("POST") && args.some((arg) => arg.endsWith("/pulls"))) {
          created = JSON.parse(input!);
        }
        return undefined;
      });
      await f.published(`missing-first-commit-${code}`);
      expect(created).toMatchObject({
        title: `Publish ${BRANCH}`,
        body: expect.stringContaining("Published from an OpenClaw session."),
      });
    },
  );

  it("negotiates a missing publication base from the workspace and cached base", async () => {
    const head = await f.head();
    const cached = await f.commit("Cached main", head);
    await f.git("update-ref", "refs/remotes/origin/main", cached);
    await f.git("push", f.remote, `${cached}:refs/heads/main`);
    const remote = await f.git(
      "-C",
      f.remote,
      "commit-tree",
      `${cached}^{tree}`,
      "-p",
      cached,
      "-m",
      "Advance main",
    );
    await f.git("-C", f.remote, "update-ref", "refs/heads/main", remote);
    interceptCommand((args) =>
      args.includes("repos/openclaw/openclaw/git/ref/heads/main")
        ? commandResult(JSON.stringify({ ref: "refs/heads/main", sha: remote }))
        : undefined,
    );

    await f.published("advanced-base");
    const fetches = f.calls.filter((args) => args.includes("fetch"));
    expect(fetches).toHaveLength(1);
    expect(fetches[0]?.filter((arg) => arg.startsWith("--negotiation-tip=")).toSorted()).toEqual(
      [`--negotiation-tip=${head}`, `--negotiation-tip=${cached}`].toSorted(),
    );
    expect(await f.head(`${remote}^{commit}`)).toBe(remote);
    expect(await f.head("refs/remotes/origin/main")).toBe(cached);
    expect(
      f.calls.some((args) => args.includes("rev-parse") && args.includes(`${head}^{tree}`)),
    ).toBe(false);
  });

  it("publishes initial work and fast-forward edits, then reuses an attributed published head across requests", async () => {
    const signedCommit = path.join(root, "signed-commit.txt");
    await fs.writeFile(
      signedCommit,
      [
        `tree ${await f.head("HEAD^{tree}")}`,
        `parent ${await f.head()}`,
        "author Fixture <fixture@example.invalid> 1700000000 +0000",
        "committer Fixture <fixture@example.invalid> 1700000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " synthetic-invalid-signature",
        " -----END PGP SIGNATURE-----",
        "",
        "Signed fixture",
        "",
      ].join("\n"),
    );
    const signedHead = await f.git("hash-object", "-t", "commit", "-w", signedCommit);
    await f.git("update-ref", "HEAD", signedHead);
    await f.git("config", "log.showSignature", "true");
    await f.git("push", f.remote, "HEAD:refs/heads/main");
    const remoteFile = path.join(root, "base-only.txt");
    await fs.writeFile(remoteFile, "remote base contents\n");
    const remoteBlob = await f.git("-C", f.remote, "hash-object", "-w", remoteFile);
    await f.git("-C", f.remote, "read-tree", signedHead);
    await f.git(
      "-C",
      f.remote,
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      remoteBlob,
      "base-only.txt",
    );
    const remoteTree = await f.git("-C", f.remote, "write-tree");
    const remoteBase = await f.git(
      "-C",
      f.remote,
      "commit-tree",
      remoteTree,
      "-p",
      signedHead,
      "-m",
      "Advance base",
    );
    await f.git("-C", f.remote, "update-ref", "refs/heads/main", remoteBase);
    interceptCommand((args) =>
      args.some((arg) => arg.startsWith("repos/openclaw/openclaw/git/ref/heads/"))
        ? commandResult(JSON.stringify({ ref: "refs/heads/main", sha: remoteBase }))
        : undefined,
    );
    vi.stubEnv("GIT_NO_LAZY_FETCH", "1");
    await expect(f.git("cat-file", "-e", remoteBase)).rejects.toThrow();
    const first = await f.published("initial");
    expect(await f.git("rev-parse", `${remoteBase}^{tree}`)).toBe(remoteTree);
    const firstHead = await f.remoteHead();
    expect(await f.publish("initial")).toEqual(first);
    await f.write("next accepted edit\n");
    const callsBeforeUpdate = f.calls.length;
    expect(await f.publish("fast-forward", true)).toMatchObject({ status: "published", url });
    expect(
      f.calls
        .slice(callsBeforeUpdate)
        .filter(
          (args) => args.includes("POST") || args.includes("PATCH") || args.includes("graphql"),
        ),
    ).toEqual([]);
    const secondHead = await f.remoteHead();
    expect(secondHead).not.toBe(firstHead);
    expect(await f.head("HEAD^")).toBe(firstHead);
    expect(await f.message()).toContain(human);
    await f.unchanged(() => f.published("separate-same-content", { headCommit: secondHead }));
  });

  it("repairs unrecognized published credit without rewriting history or importing body examples", async () => {
    await f.published("initial");
    const other = "Co-authored-by: example <99+example@users.noreply.github.com>";
    const layouts = [
      `${human}\n\nWorked on by:\n- @alice\n\n${marker}`,
      `${human}\n\n${other}\n${marker}`,
      `${human}\n\n${marker}`,
      ["Example:", "```text", human, other, "```", "", marker].join("\n"),
    ];
    for (const [index, layout] of layouts.entries()) {
      const message = `Implementation credit\n\n${layout}`;
      const previous = await f.publishMessage(message);
      expect(await f.parsed()).not.toContain(human);
      const tree = await f.head("HEAD^{tree}");
      f.calls.length = 0;
      const repaired = await f.published(`repair-${index}`);
      expect(await f.parsed()).toBe(
        `${human}\nSigned-off-by: ${publisher}\nOpenClaw-Publication: ${repaired.requestId}`,
      );
      expect(await f.commitFacts()).toEqual({ parent: previous, tree });
      expect(await f.message(previous)).toBe(message);
      expect(f.calls.filter((args) => args.includes("commit-tree"))).toHaveLength(1);
      expect(f.calls.some((args) => args.includes("POST"))).toBe(false);
      const beforeReplay = await f.head();
      await f.unchanged(async () => {
        expect(await f.publish(`repair-${index}`)).toEqual(repaired);
        await f.published(`reuse-${index}`, { headCommit: beforeReplay });
      });
    }
    const valid = await f.publishMessage(`Implementation credit\n\n---\n\n${human}\n${marker}`);
    expect(await f.parsed()).toBe(`${human}\n${marker}`);
    await f.unchanged(() => f.published("markdown-separator", { headCommit: valid }));
  });

  it("reuses an existing Gateway marker with UTF-8 credit despite its legacy encoding header", async () => {
    const credit = "Co-authored-by: José <jose@example.test>";
    mocks.attribution.mockReturnValue({ trailers: [credit], logins: ["jose"], prompt: "" });
    await f.git("config", "i18n.commitEncoding", "ISO-8859-1");
    await f.published("initial");
    const head = await f.publishMessage(
      ["Publish", "", credit, `Signed-off-by: ${publisher}`, marker].join("\n"),
    );
    expect(await f.git("cat-file", "commit", head)).toContain("encoding ISO-8859-1\n");
    await f.unchanged(() => f.published("reuse-gateway-marker", { headCommit: head }));
  });

  it("writes UTF-8 publisher credit regardless of the worktree commit encoding", async () => {
    const credit = "Co-authored-by: José <jose@example.test>";
    mocks.attribution.mockReturnValue({ trailers: [credit], logins: ["jose"], prompt: "" });
    await f.git("config", "i18n.commitEncoding", "ISO-8859-1");
    await f.git("commit", "-am", "Original contribution", "--signoff");
    await f.published("empty-marker");
    const head = await f.head();
    const message = await f.git("log", "-1", "--encoding=UTF-8", "--format=%B", head);
    expect(message).toContain(`${credit}\nSigned-off-by: ${publisher}\n`);
    expect(await f.git("config", "i18n.commitEncoding")).toBe("ISO-8859-1");
    await f.unchanged(() => f.published("reuse-empty-marker", { headCommit: head }));
  });

  it.each(["UTF-8", "ISO-8859-1"])(
    "reuses a published Latin-1 marker with Git log output set to %s",
    async (encoding) => {
      await f.git("config", "i18n.logOutputEncoding", encoding);
      await f.published("initial");
      const credit = "Co-authored-by: José <jose@example.test>";
      mocks.attribution.mockReturnValue({ trailers: [credit], logins: ["jose"], prompt: "" });
      const file = path.join(root, "marker-message.txt");
      await fs.writeFile(file, ["Reviewed change", "", credit, marker, ""].join("\n"), "latin1");
      await f.git("-c", "i18n.commitEncoding=ISO-8859-1", "commit", "--allow-empty", "-F", file);
      const head = await f.head();
      await f.git("push", f.remote, `${head}:refs/heads/${BRANCH}`);
      f.pr.headSha = head;
      await f.unchanged(() => f.published("reuse-legacy-marker", { headCommit: head }));
    },
  );

  it("adds missing contributor credit instead of silently reusing an older attributed head", async () => {
    await f.published("initial");
    const previousHead = await f.remoteHead();
    const tree = await f.head("HEAD^{tree}");
    const trailer = "Co-authored-by: bob <8+bob@users.noreply.github.com>";
    mocks.attribution.mockReturnValue({ trailers: [trailer], logins: ["bob"], prompt: "" });
    await f.published("new-credit");
    expect(await f.commitFacts()).toEqual({ parent: previousHead, tree });
    expect(await f.message()).toContain(trailer);
    const head = await f.remoteHead();
    await f.published("same-credit", { headCommit: head });

    mocks.attribution.mockReturnValue(undefined);
    await f.published("no-current-human", { headCommit: head });
    await f.write("work without current human credit\n");
    await f.published("new-work-no-human");
    expect(await f.git("show", "-s", "--format=%(trailers:key=Co-authored-by,only)", "HEAD")).toBe(
      "",
    );
    const uncredited = await f.remoteHead();
    await f.published("reuse-no-human", { headCommit: uncredited });
  });

  async function signHead(message: string) {
    const key = path.join(root, "signing-key");
    const signers = path.join(root, "allowed-signers");
    const generated = await f.local(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);
    expect(generated.code, generated.stderr.toString()).toBe(0);
    await fs.writeFile(
      signers,
      `publication@example.test ${await fs.readFile(`${key}.pub`, "utf8")}`,
    );
    await f.git("config", "gpg.format", "ssh");
    await f.git("config", "user.signingkey", key);
    await f.git("commit", "-S", "-am", message);
    const verify = (cwd: string, ref: string) =>
      f.git("-C", cwd, "-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", ref);
    await verify(f.cwd, "HEAD");
    return verify;
  }

  it.each([false, true])(
    "keeps an SSH-signed head through a lost PR response and replay (credit: %s)",
    async (credit) => {
      if (!credit) {
        mocks.attribution.mockReturnValue(undefined);
      }
      const verify = await signHead(
        credit
          ? `Reviewed change\n\n${human}\nSigned-off-by: Example <example@example.test>`
          : "Reviewed change",
      );
      const head = await f.head();
      const tree = await f.head("HEAD^{tree}");
      const run = mocks.runCommand.getMockImplementation()!;
      mocks.runCommand.mockImplementation(async (argv, options) => {
        const result = await run(argv, options);
        return argv.includes("POST") ? commandResult("", 1) : result;
      });
      const result = await f.published("signed", { headCommit: head });
      expect(await f.publish("signed")).toEqual(result);
      await f.published("same-signed-head", { headCommit: head });
      expect(await f.head()).toBe(head);
      expect(await f.remoteHead()).toBe(head);
      expect(f.pr.headSha).toBe(head);
      expect(await f.git("-C", f.remote, "rev-parse", `${head}^{tree}`)).toBe(tree);
      await verify(f.remote, `refs/heads/${BRANCH}`);
      expect(f.calls.filter((args) => args.includes("push"))).toHaveLength(1);
      expect(f.calls.filter((args) => args.includes("POST"))).toHaveLength(1);
      expect(
        f.calls.some((args) => args.includes("commit-tree") || args.includes("update-ref")),
      ).toBe(false);
    },
  );

  it("recognizes GitHub co-author trailers regardless of the local trailer separator", async () => {
    await f.git("config", "trailer.separators", "%");
    const verify = await signHead(`Reviewed change\n\n${human}`);
    const head = await f.head();
    await f.published("custom-separator", { headCommit: head });
    expect(await f.remoteHead()).toBe(head);
    expect(f.pr.headSha).toBe(head);
    await verify(f.remote, head);
  });

  it.each([true, false])(
    "checks exact SSH-signed credit under a non-UTF-8 Git log encoding (match: %s)",
    async (match) => {
      const required = "Co-authored-by: José <jose@example.test>";
      mocks.attribution.mockReturnValue({ trailers: [required], logins: ["jose"], prompt: "" });
      await f.git("config", "i18n.logOutputEncoding", "ISO-8859-1");
      const credit = match ? required : required.replace("José", "Jose");
      const verify = await signHead(`Reviewed change\n\n${credit}`);
      const head = await f.head();
      if (!match) {
        await f.rejected("missing-accent", "identity_changed", "unpublished commit");
        return;
      }
      await f.published("accented-credit", { headCommit: head });
      expect(await f.head()).toBe(head);
      expect(await f.remoteHead()).toBe(head);
      expect(f.pr.headSha).toBe(head);
      await verify(f.remote, head);
    },
  );

  it("recognizes mixed-case co-author keys on an SSH-signed head without changing contributor values", async () => {
    const credit = human.replace("Co-authored-by:", "Co-Authored-By:");
    const verify = await signHead(`Reviewed change

${credit}`);
    const head = await f.head();
    await f.published("mixed-case-credit", { headCommit: head });
    const required = human.replace("7+alice@", "8+alice@");
    mocks.attribution.mockReturnValue({ trailers: [required], logins: ["alice"], prompt: "" });
    await f.rejected("different-contributor", "identity_changed", "new signed commit");
    await f.git("commit", "--allow-empty", "-S", "-m", `Add contributor credit\n\n${required}`);
    const child = await f.head();
    expect(await f.head("HEAD^")).toBe(head);
    await f.published("credit-follow-up", { headCommit: child });
    expect(await f.remoteHead()).toBe(child);
    expect(f.pr.headSha).toBe(child);
    expect(f.calls.some((args) => args.includes("POST"))).toBe(false);
    await verify(f.remote, head);
    await verify(f.remote, child);
  });

  it("does not credit a partial match in a folded trailer on an SSH-signed head", async () => {
    await signHead(["Reviewed change", "", human, " continued value"].join("\n"));
    await f.rejected("folded-credit", "identity_changed", "re-sign");
  });

  it("refuses missing contributor credit on an SSH-signed head without treating prose as credit", async () => {
    await signHead(`Reviewed change\n\n${human}\n\nExample only.`);
    await f.rejected("missing-credit", "identity_changed", "unpublished commit");
  });

  it("does not mistake sample SSH headers in an unsigned message for a signature", async () => {
    mocks.attribution.mockReturnValue(undefined);
    await f.git(
      "commit",
      "-am",
      "Example\n\ngpgsig -----BEGIN SSH SIGNATURE-----\n example\n -----END SSH SIGNATURE-----",
    );
    const source = await f.head();
    const result = await f.published("unsigned-example");
    expect(await f.head("HEAD^")).toBe(source);
    expect(await f.message()).toContain(`OpenClaw-Publication: ${result.requestId}`);
  });

  it("signs off only the empty marker when publishing a signed-off contribution", async () => {
    await f.git("commit", "-am", "topic edit", "-m", human, "--signoff");
    const source = await f.head();
    const tree = await f.head("HEAD^{tree}");
    const published = await f.publish("signed-off", true);
    const head = await f.remoteHead();
    expect(published).toMatchObject({ status: "published", url, headCommit: head });
    expect(await f.commitFacts()).toEqual({ parent: source, tree });
    const signoff = (ref: string) =>
      f.git("show", "-s", "--format=%(trailers:key=Signed-off-by,valueonly)", ref);
    for (const commit of [source, head]) {
      expect(await signoff(commit)).toBe(await f.git("show", "-s", "--format=%an <%ae>", commit));
    }
    expect(await signoff(head)).toBe(publisher);
    await f.unchanged(async () => expect(await f.publish("signed-off", true)).toEqual(published));

    await f.write("uncommitted edit\n");
    await f.published("edited");
    expect(await f.git("show", "HEAD:artifact.txt")).toBe("uncommitted edit");
    expect(await signoff(await f.remoteHead())).toBe("");
  });

  it("pushes the next edit when a transcript update overlaps source admission", async () => {
    await f.published("initial");
    const previous = await f.remoteHead();
    await f.write("second edit\n");
    let refreshed = false;
    using _ = sqliteWorkerOwnerProbe.admission(operationAdmission, (request, grant, admit) => {
      if (request.stage !== "prepare" || request.facts !== "sqlite-source-fence") {
        return admit(request, grant);
      }
      admit(request, (prepare) =>
        grant(() => {
          prepare?.();
          sessionChanges.emit({
            sessionKey: SESSION_KEY,
            scope: "transcript",
            facts: { kind: "unchanged" },
          });
          refreshed = true;
        }),
      );
    });
    const result = await f.published("next-edit");
    const head = await f.remoteHead();
    expect(refreshed).toBe(true);
    expect(head).not.toBe(previous);
    expect(result).toMatchObject({ headCommit: head });
    expect(await f.git("-C", f.remote, "show", `${head}:artifact.txt`)).toBe("second edit");
  });

  it("publishes initial work after its branch reflog is recreated", async () => {
    await f.write("committed topic edit\n");
    await f.git("add", "artifact.txt");
    await f.git("commit", "-m", "topic edit");
    const sourceHead = await f.head();
    const sourceTree = await f.head("HEAD^{tree}");
    await f.git("branch", "-m", "saved-topic");
    await f.git("switch", "-c", BRANCH, sourceHead);
    f.calls.length = 0;

    await f.published("after-reflog-change");

    expect(await f.commitFacts()).toEqual({ parent: sourceHead, tree: sourceTree });
    expect(await f.remoteHead()).toBe(await f.head());
    expect(f.calls.filter((args) => args.includes("POST"))).toHaveLength(1);
  });

  it("rejects unrelated initial history without changing the workspace or remote", async () => {
    const unrelated = await f.commit("unrelated root");
    await f.git("update-ref", `refs/heads/${BRANCH}`, unrelated);
    await f.rejected("unrelated-base", "workspace_changed", "no shared Git history");
  });

  it("refuses to overwrite a diverged published branch", async () => {
    await f.git("add", "artifact.txt");
    await f.git("commit", "-m", "source change");
    await f.published("initial");
    const remoteCommit = await f.commit("remote change");
    await f.git("push", f.remote, `${remoteCommit}:refs/heads/foreign`);
    await f.git("-C", f.remote, "update-ref", `refs/heads/${BRANCH}`, remoteCommit);
    await f.write("staged after divergence\n");
    await f.git("add", "artifact.txt");
    await f.write("unstaged after divergence\n");
    expect(await f.publish("diverged")).toMatchObject({
      status: "failed",
      code: "push_rejected",
      nextAction: expect.stringContaining("stale info"),
    });
    expect(await f.remoteHead()).toBe(remoteCommit);
  });

  it.each([
    ["missing release note", "(pre-receive hook declined)"],
    ["GH006: Protected branch update failed", "remote: GH006: Protected branch update failed"],
    ["custom policy refused", "(pre-receive hook declined)"],
  ])(
    "reports one line and no hook output for a rejected push: %s",
    async (hookReason, guidance) => {
      const hook = path.join(f.remote, "hooks", "pre-receive");
      await fs.writeFile(
        hook,
        `#!/bin/sh\nprintf '%s\\n' '${hookReason}' 'violet-orchid-fog-972' 'ghp_Q7…9aK4' >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      const receipt = await f.publish("rejected-push");
      expect(receipt).toMatchObject({
        status: "failed",
        code: "push_rejected",
        nextAction: expect.stringMatching(/Retry the publication\.$/u),
      });
      expect(receipt).toMatchObject({ nextAction: expect.stringContaining(guidance) });
      expect(JSON.stringify(receipt)).not.toMatch(/violet-orchid-fog-972|ghp_Q7|9aK4|\\n/u);
      expect(await f.coordinator.readAsync(receipt.requestId)).toEqual(receipt);
      expect(await f.remoteHead()).toBe("");
      expect(f.calls.some((args) => args.includes("POST"))).toBe(false);
    },
  );

  it("explains when the remote cannot lock the branch for a fast-forward update", async () => {
    await f.published("initial");
    const before = await f.remoteHead();
    await f.write("update\n");
    const lock = path.join(f.remote, "refs", "heads", `${BRANCH}.lock`);
    await fs.writeFile(lock, "");
    const receipt = await f.publish("locked-ref");
    expect(await f.remoteHead()).toBe(before);
    expect(receipt).toMatchObject({
      code: "push_rejected",
      nextAction: expect.stringMatching(/\[remote rejected\].*Retry the publication\.$/u),
    });
    expect(JSON.stringify(receipt)).not.toContain(lock);
    await fs.unlink(lock);
    await f.published("lock-released");
  });

  it("reports the HTTP status of a failed fast-forward push without exposing transport output", async () => {
    await f.published("initial");
    const before = await f.remoteHead();
    await f.write("update\n");
    await withServer(
      (_req, res) => res.writeHead(503).end("private-server-detail"),
      async (baseUrl) => {
        const transport = mocks.runCommand.getMockImplementation()!;
        mocks.runCommand.mockImplementation((argv: string[], options) =>
          argv.includes("push")
            ? f.local(argv.with(argv.indexOf("--") + 1, `${baseUrl}/private-path`))
            : transport(argv, options),
        );
        const receipt = await f.publish("http-rejection");
        expect(receipt).toMatchObject({
          code: "push_rejected",
          nextAction: expect.stringMatching(/(?:HTTP |returned error: )503\b/u),
        });
        expect(JSON.stringify(receipt)).not.toMatch(/private-path|private-server-detail/u);
        expect(await f.remoteHead()).toBe(before);
      },
    );
  });

  it("continues the canonical PR when the configured repository uses different casing", async () => {
    const repository = await mocks.resolveRepository(f.cwd);
    mocks.resolveRepository.mockResolvedValue({
      ...repository,
      originUrl: "git@github.com:OpenClaw/OpenClaw.git",
    });
    const transport = mocks.runCommand.getMockImplementation()!;
    mocks.runCommand.mockImplementation((argv: string[], options: unknown) =>
      transport(
        argv.map((arg) =>
          arg.replace(/^repos\/OpenClaw\/OpenClaw(?=\/|$)/u, "repos/openclaw/openclaw"),
        ),
        options,
      ),
    );
    await f.published("case-alias-first");
    await f.write("saved update through the same repository alias\n");
    await f.published("case-alias-update");
  });
});
