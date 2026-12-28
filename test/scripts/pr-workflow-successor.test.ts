import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createBaselineFixture, reuseBaselineFixture } from "./pr-baseline-native.test-support.js";
import {
  advanceSuccessorMain,
  bindingRef,
  describePosix,
  expectExit,
  gitFault,
  lockRef,
  verifyPublishedMerge,
} from "./pr-workflow-successor.test-support.js";
const retained = [
  "prep-context.env",
  "pr-meta.json",
  "pr-meta.env",
  "review.json",
  "correction-review.json",
  "correction-incoming-review.json",
  "prep.env",
];

function createFixture(root: string, baseline = false) {
  const f = createBaselineFixture(root, 1);
  if (baseline) {
    f.pass("prepare-baseline-refresh", f.manifest(f.advanceMain("baseline")));
    f.approve();
  }
  const head = f.prepGit("rev-parse", "HEAD");
  const tree = f.prepGit("rev-parse", "HEAD^{tree}");
  const hosted = f.prepGit("commit-tree", "-S", tree, "-p", f.incoming, "-m", "Hosted alias");
  f.git(f.repo, "update-ref", "refs/heads/topic", hosted);
  f.preparePublication();
  const complete = spawnSync(
    process.platform === "darwin" ? "/bin/bash" : "bash",
    [
      "-c",
      `
set -euo pipefail
source "$1/scripts/pr-lib/prepare-core.sh"
source .local/prep-context.env
source .local/gates.env
PR_AUTHOR=fixture
PUSH_REPLACED_HOSTED_ANCESTRY=false
resolve_contributor_coauthor_email() { return 1; }
complete_prepare_push "$2" "$3" "$4" "$4" "$2"
`,
      "complete-fixture",
      f.repo,
      hosted,
      head,
      f.incoming,
    ],
    { cwd: f.worktree, env: f.env, encoding: "utf8" },
  );
  expectExit(complete, 0);
  f.writeLocal("gates-build.log", "previous exact-head build\n");
  const binding = f.git(f.repo, "rev-parse", bindingRef);
  const source = JSON.parse(f.git(f.repo, "show", `${binding}:binding.json`)).source as string;
  writeFileSync(join(f.repo, "workflow-version"), "repaired workflow\n");
  f.git(f.repo, "add", "workflow-version");
  f.git(f.repo, "commit", "-qm", "fix: workflow successor fixture");
  const current = f.git(f.repo, "rev-parse", "HEAD");
  f.git(
    f.repo,
    "config",
    "--add",
    `url.${f.repo}.insteadOf`,
    "https://github.com/openclaw/openclaw.git",
  );
  f.git(f.repo, "remote", "set-url", "origin", "https://github.com/openclaw/openclaw.git");
  f.git(f.repo, "fetch", "-q", "origin", "main");
  const review = f.prepGit("hash-object", "--no-filters", f.local("correction-review.json"));
  const values = {
    "--expected-binding": binding,
    "--from-workflow": source,
    "--to-workflow": current,
    "--expected-head": head,
    "--expected-tree": tree,
    "--expected-review": review,
    "--expected-hosted-head": hosted,
  };
  const args = (overrides: Partial<typeof values> = {}) =>
    Object.entries({ ...values, ...overrides }).flat();
  const files = f.snapshot([...retained, ...(baseline ? ["prepare-baseline.json"] : [])]);
  const originalGate = f.readLocal("gates.env");
  const unchanged = () => {
    f.expectSnapshot(files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(head);
    expect(f.prepGit("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(f.prepGit("status", "--porcelain", "--untracked-files=no")).toBe("");
    f.prepGit("verify-commit", head);
    f.prepGit("verify-commit", hosted);
    f.git(f.repo, "verify-commit", current);
  };
  const transition = (extra: NodeJS.ProcessEnv = {}) =>
    f.run("prepare-workflow-successor", args(), extra);
  return {
    ...f,
    binding,
    source,
    current,
    head,
    tree,
    hosted,
    review,
    args,
    unchanged,
    transition,
    originalGate,
  };
}

const ordinaryFixture = reuseBaselineFixture(createFixture);
const baselineFixture = reuseBaselineFixture((root) => createFixture(root, true));
const fixture = (baseline = false) => (baseline ? baselineFixture : ordinaryFixture)();

describePosix("workflow successor selection handoff", () => {
  it.each(["initial", "tracking", "handoff", "qualification"] as const)(
    "retains the selected workflow when unrelated main advances during %s",
    (phase) => {
      const f = fixture();
      const changed = phase === "initial" || phase === "qualification";
      const selectedTree = f.git(f.repo, "rev-parse", `${f.current}^{tree}`);
      let tree = selectedTree;
      if (changed) {
        const path = "unrelated-change.md";
        const inventory = f.git(
          f.repo,
          "show",
          `${f.current}:scripts/pr-lib/wrapper-components.txt`,
        );
        expect(inventory.split("\n")).not.toContain(path);
        writeFileSync(join(f.repo, path), "Unrelated documentation\n");
        f.git(f.repo, "add", "--", path);
        tree = f.git(f.repo, "write-tree");
        expect(tree).not.toBe(selectedTree);
      }
      const advanced = f.git(
        f.repo,
        "commit-tree",
        "-S",
        tree,
        "-p",
        f.current,
        "-m",
        "Unrelated main advance",
      );
      if (changed) {
        f.git(f.repo, "reset", "--hard", f.current);
      }
      const { fetched, handoff, extra } = advanceSuccessorMain(f, advanced, phase);
      const initial = phase === "initial" ? advanced : f.current;
      expect(
        f.git(f.repo, "rev-parse", "refs/heads/main", "refs/remotes/origin/main").split("\n"),
      ).toEqual([initial, initial]);
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      expectExit(f.transition(extra), 0);
      if (phase === "tracking" || phase === "handoff") {
        expect(readFileSync(handoff, "utf8").trim().split("\n")).toEqual([
          phase === "tracking" ? f.current : advanced,
          advanced,
        ]);
      }
      expect(readFileSync(fetched, "utf8").trim()).toBe(
        phase === "tracking" ? f.current : advanced,
      );
      expect(JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`))).toMatchObject({
        predecessor: f.binding,
        source: f.current,
        continuation: { head: f.head, tree: f.tree, hostedHead: f.hosted, review: f.review },
      });
      f.expectAbsent("gates.env");
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      expect(readFileSync(f.local(`${archives[0]}/gates.env`))).toEqual(f.originalGate);
      expect(f.prepGit("branch", "--show-current")).toBe("pr-42-prep");
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      f.unchanged();
    },
  );

  it.each(
    (["initial", "qualification"] as const).flatMap((phase) =>
      [
        "content",
        "mode",
        "inventory addition",
        "inventory removal",
        "missing inventory",
        "nonancestor",
      ].map((fault) => ({ phase, fault })),
    ),
  )("refuses $fault during $phase without retiring qualification", ({ phase, fault }) => {
    const f = fixture();
    const component = "scripts/lib/record-shared.mjs";
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    if (fault === "content") {
      writeFileSync(join(f.repo, component), readFileSync(join(f.repo, component), "utf8") + "\n");
    } else if (fault === "inventory addition") {
      writeFileSync(join(f.repo, "docs/new-component.md"), "new wrapper input\n");
      writeFileSync(
        join(f.repo, inventory),
        readFileSync(join(f.repo, inventory), "utf8") + "docs/new-component.md\n",
      );
    } else if (fault === "inventory removal") {
      const before = readFileSync(join(f.repo, inventory), "utf8");
      expect(before.split("\n")).toContain(component);
      writeFileSync(
        join(f.repo, inventory),
        before
          .split("\n")
          .filter((path) => path !== component)
          .join("\n"),
      );
    } else if (fault === "missing inventory") {
      f.git(f.repo, "rm", inventory);
    }
    f.git(f.repo, "add", "--all");
    if (fault === "mode") {
      f.git(f.repo, "update-index", "--chmod=+x", component);
    }
    const advanced = f.git(
      f.repo,
      "commit-tree",
      "-S",
      f.git(f.repo, "write-tree"),
      "-p",
      fault === "nonancestor" ? f.source : f.current,
      "-m",
      "Changed qualification source",
    );
    f.git(f.repo, "reset", "--hard", f.current);
    const previousArchives = readdirSync(join(f.worktree, ".local")).filter((name) =>
      name.startsWith("prep-evidence."),
    );
    const { fetched, extra } = advanceSuccessorMain(f, advanced, phase);
    const result = f.transition(extra);
    if (phase === "qualification") {
      expect(readFileSync(fetched, "utf8").trim()).toBe(advanced);
    } else {
      expect(existsSync(fetched)).toBe(false);
    }
    expectExit(result, 1);
    expect(result.stdout + result.stderr).toContain(
      fault === "nonancestor" || (phase === "initial" && fault === "missing inventory")
        ? "Git read failed"
        : phase === "initial" || fault === "mode"
          ? "Workflow successor differs from authenticated current main"
          : "Current main workflow changed",
    );
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(f.originalGate);
    expect(
      readdirSync(join(f.worktree, ".local")).filter((name) => name.startsWith("prep-evidence.")),
    ).toEqual(previousArchives);
    f.unchanged();
  });

  it("refuses a selected workflow that does not descend from the bound source", () => {
    const f = fixture();
    const tree = f.git(f.repo, "rev-parse", `${f.current}^{tree}`);
    const selected = f.git(f.repo, "commit-tree", "-S", tree, "-m", "Unrelated workflow root");
    const advanced = f.git(
      f.repo,
      "commit-tree",
      "-S",
      tree,
      "-p",
      f.current,
      "-p",
      selected,
      "-m",
      "Main includes both workflow histories",
    );
    f.git(f.repo, "merge-base", "--is-ancestor", f.source, advanced);
    f.git(f.repo, "merge-base", "--is-ancestor", selected, advanced);
    const previousArchives = readdirSync(join(f.worktree, ".local")).filter((name) =>
      name.startsWith("prep-evidence."),
    );
    const { fetched, extra } = advanceSuccessorMain(f, advanced, "initial");
    const result = f.run(
      "prepare-workflow-successor",
      f.args({ "--to-workflow": selected }),
      extra,
    );
    expectExit(result, 1);
    expect(result.stdout + result.stderr).toContain("Git read failed");
    expect(existsSync(fetched)).toBe(false);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(f.originalGate);
    expect(
      readdirSync(join(f.worktree, ".local")).filter((name) => name.startsWith("prep-evidence.")),
    ).toEqual(previousArchives);
    f.unchanged();
  });
});

function reviewBase(f: ReturnType<typeof createBaselineFixture>, head: string) {
  const tree = f.prepGit("rev-parse", "HEAD^{tree}");
  const binding = f.git(f.repo, "rev-parse", bindingRef);
  const source = JSON.parse(f.git(f.repo, "show", `${binding}:binding.json`)).source as string;
  return { head, tree, binding, source };
}

function reviewSuccessor(
  f: ReturnType<typeof createBaselineFixture>,
  { head, tree, binding, source }: ReturnType<typeof reviewBase>,
  selector: "--ready-review" | "--incoming-review",
) {
  const current = f.git(f.repo, "rev-parse", "HEAD");
  f.git(f.repo, "config", `url.${f.repo}.insteadOf`, "https://github.com/openclaw/openclaw.git");
  f.git(f.repo, "remote", "set-url", "origin", "https://github.com/openclaw/openclaw.git");
  f.git(f.repo, "fetch", "-q", "origin", "main");
  const review = f.prepGit("hash-object", "--no-filters", f.local("review.json"));
  const args = [
    "--expected-binding",
    binding,
    "--from-workflow",
    source,
    "--to-workflow",
    current,
    "--expected-head",
    head,
    "--expected-tree",
    tree,
    "--expected-review",
    review,
    "--expected-hosted-head",
    head,
    selector,
  ];
  return { current, review, args };
}

const readyFixture = reuseBaselineFixture((root) => {
  const f = createBaselineFixture(root, 1, "IMPORTANT", undefined, "ready");
  const base = reviewBase(f, f.publish());
  writeFileSync(join(f.repo, "workflow-version"), "READY successor fixture\n");
  f.git(f.repo, "add", "workflow-version");
  f.git(f.repo, "commit", "-qm", "fix: READY workflow fixture");
  const successor = reviewSuccessor(f, base, "--ready-review");
  const files = f.snapshot([
    "prep-context.env",
    "pr-meta.json",
    "pr-meta.env",
    "review-mode.env",
    "review.json",
    "prep.env",
    "prepare-push-result.env",
  ]);
  return { ...f, ...base, ...successor, files };
});

const incomingFixture = reuseBaselineFixture((root) => {
  const f = createBaselineFixture(root, 1, "IMPORTANT", undefined, "incoming");
  f.prepGit("checkout", "--detach", f.incoming);
  const base = reviewBase(f, f.incoming);
  const cache = join(f.repo, "scripts/pr-lib/cache-lifetime.mjs");
  writeFileSync(cache, readFileSync(cache, "utf8") + "\n// Selected incoming workflow fixture.\n");
  const cacheHash = createHash("sha256").update(readFileSync(cache)).digest("hex");
  f.git(f.repo, "add", "scripts/pr-lib/cache-lifetime.mjs");
  f.git(f.repo, "commit", "-qm", "fix: incoming workflow fixture");
  const successor = reviewSuccessor(f, base, "--incoming-review");
  const files = f.snapshot([
    "pr-meta.json",
    "pr-meta.env",
    "review-mode.env",
    "review-context.env",
    "review.json",
  ]);
  return { ...f, ...base, ...successor, files, cache, cacheHash };
});

describePosix("incoming READY workflow succession", () => {
  it("upgrades the reviewed workflow and enters ordinary preparation without fabricating preparation", () => {
    const f = incomingFixture();
    f.expectAbsent("prep-context.env", "prep.env", "gates.env", "correction-review.json");
    expectExit(f.run("prepare-workflow-successor", f.args), 0);
    f.expectSnapshot(f.files);
    f.expectAbsent("prep-context.env", "prep.env", "gates.env", "correction-review.json");
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.prepGit("branch", "--show-current")).toBe("");
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    const record = JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`));
    expect(record).toMatchObject({
      version: 3,
      predecessor: f.binding,
      source: f.current,
      continuation: {
        reviewKind: "incoming",
        head: f.head,
        tree: f.tree,
        hostedHead: f.head,
        review: f.review,
      },
    });
    const reachable = new Set(
      f
        .git(f.repo, "rev-list", "--objects", bindingRef)
        .split("\n")
        .map((line) => line.split(" ")[0]),
    );
    for (const name of Object.keys(f.files)) {
      expect(reachable, name).toContain(f.prepGit("hash-object", "--no-filters", f.local(name)));
    }
    writeFileSync(
      f.cache,
      readFileSync(f.cache, "utf8") + "\n// Later canonical workflow fixture.\n",
    );
    f.git(f.repo, "add", "scripts/pr-lib/cache-lifetime.mjs");
    f.git(f.repo, "commit", "-qm", "fix: later canonical workflow fixture");
    f.git(f.repo, "fetch", "-q", "origin", "main");
    const bootstrapRevision = f.git(f.repo, "rev-parse", "refs/remotes/origin/main");
    expect(bootstrapRevision).not.toBe(f.current);
    const bootstrapCache = f.git(
      f.repo,
      "rev-parse",
      `${bootstrapRevision}:scripts/pr-lib/cache-lifetime.mjs`,
    );
    const observed = join(f.root, "materializer-observations");
    writeFileSync(
      join(f.root, "bin/node"),
      `#!/bin/sh
if [ "$#" -eq 8 ] && [ "$1" = --input-type=module ] && [ "$2" = - ]; then
  case "$3" in
    */materialize-dependencies.mjs)
    bootstrap_cache=$("$OPENCLAW_PR_GIT" hash-object --no-filters "$7") || exit
    '${process.execPath}' -e '
      const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
      const [materializer, revision, bootstrapCache, bootstrapRevision]=process.argv.slice(1);
      const cache=path.join(path.dirname(materializer),"cache-lifetime.mjs");
      fs.appendFileSync(${JSON.stringify(observed)},JSON.stringify({materializer,revision,bootstrapCache,bootstrapRevision,cacheHash:crypto.createHash("sha256").update(fs.readFileSync(cache)).digest("hex")})+"\\n");
    ' -- "$3" "$6" "$bootstrap_cache" "$8" || exit ;;
  esac
fi
exec '${process.execPath}' "$@"
`,
      { mode: 0o700 },
    );
    expectExit(f.run("prepare-init"), 0);
    const materializers = readFileSync(observed, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(new Set(materializers.map((entry) => entry.bootstrapCache))).toEqual(
      new Set([bootstrapCache]),
    );
    expect(
      materializers.some(
        (entry) =>
          entry.materializer.includes("openclaw-pr-anchor-v3.") &&
          entry.cacheHash === f.cacheHash &&
          entry.revision === f.current &&
          entry.bootstrapRevision === bootstrapRevision,
      ),
    ).toBe(true);
    f.expectSnapshot(f.files);
    expect(f.readLocal("prep-context.env").toString()).toContain("PREP_REVIEW_MODE=ready");
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    f.expectAbsent("prep.env", "gates.env", "correction-review.json");
  });

  it.each([
    "prep-context.env",
    "prep.env",
    "gates.env",
    "prepare-push-result.env",
    "correction-review.json",
    "pending-proof-acceptance.json",
    "review-transition.json",
    "merge-output.log",
  ])("preserves incompatible retained %s before any recovery", (name) => {
    const f = incomingFixture();
    const bytes = "retained state must not be consumed\n";
    f.writeLocal(name, bytes);
    const result = f.run("prepare-workflow-successor", f.args);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.readLocal(name).toString()).toBe(bytes);
    f.expectSnapshot(f.files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
  });

  it.each(["review mode", "review head", "symlink", "hosted head"])(
    "refuses changed incoming %s authority",
    (fault) => {
      const f = incomingFixture();
      if (fault === "review mode") {
        f.writeLocal("review-mode.env", "REVIEW_MODE=main\n");
      }
      if (fault === "review head") {
        f.writeLocal(
          "pr-meta.env",
          f.readLocal("pr-meta.env").toString().replace(f.head, f.source),
        );
      }
      if (fault === "symlink") {
        unlinkSync(f.local("review-context.env"));
        symlinkSync(f.local("review-mode.env"), f.local("review-context.env"));
      }
      if (fault === "hosted head") {
        f.git(f.repo, "update-ref", "refs/heads/topic", f.source);
      }
      const result = f.run("prepare-workflow-successor", f.args);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
      expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
      f.expectAbsent("prep-context.env", "prep.env", "gates.env");
    },
  );

  it.each(["before CAS", "after CAS", "lock race"] as const)(
    "preserves incoming review through %s interruption",
    (phase) => {
      const f = incomingFixture();
      const result = f.run("prepare-workflow-successor", f.args, gitFault(f, phase));
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(existsSync(join(f.root, "fault-reached"))).toBe(true);
      f.expectSnapshot(f.files);
      f.expectAbsent("prep-context.env", "prep.env", "gates.env");
      expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.repo, "rev-parse", bindingRef) === f.binding).toBe(phase !== "after CAS");
    },
  );
});

describePosix("ordinary READY workflow succession", () => {
  it("upgrades the READY workflow across an owner profile-name change without rewriting evidence", () => {
    const f = readyFixture();
    mkdirSync(join(f.repo, ".local"), { recursive: true });
    writeFileSync(
      join(f.repo, ".local", "live.json"),
      JSON.stringify({
        head: {
          ref: "topic",
          sha: f.head,
          repo: {
            id: 1,
            node_id: "R_fixture",
            full_name: "fixture/repo",
            name: "repo",
            html_url: "https://github.com/fixture/repo",
            owner: { login: "fixture", name: "Profile Name" },
          },
        },
      }),
    );
    const result = f.run("prepare-workflow-successor", f.args);
    expectExit(result, 0);
    f.expectSnapshot(f.files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
    f.prepGit("verify-commit", f.head);
    f.expectAbsent("gates.env", "correction-review.json");
    const archive = readdirSync(join(f.worktree, ".local")).find(
      (name) =>
        name.startsWith("prep-evidence.") && existsSync(f.local(`${name}/ready-review-snapshot`)),
    )!;
    for (const [name, bytes] of Object.entries(f.files)) {
      expect(readFileSync(f.local(`${archive}/${name}`))).toEqual(bytes);
    }
    expect(readFileSync(f.local(`${archive}/ready-review-snapshot`), "utf8")).toContain(
      ".local/correction-review.json absent",
    );
    const record = JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`));
    expect(record).toMatchObject({
      version: 3,
      predecessor: f.binding,
      source: f.current,
      continuation: {
        reviewKind: "ready",
        head: f.head,
        tree: f.tree,
        hostedHead: f.head,
        review: f.review,
      },
    });
    const reachable = new Set(
      f
        .git(f.repo, "rev-list", "--objects", bindingRef)
        .split("\n")
        .map((line) => line.split(" ")[0]),
    );
    for (const name of Object.keys(f.files)) {
      expect(reachable, name).toContain(f.prepGit("hash-object", "--no-filters", f.local(name)));
    }
    expectExit(f.run("prepare-gates"), 0);
    f.expectSnapshot(f.files);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
    expect(f.readLocal("gates.env").toString()).toContain("GATES_MODE=github_pending");
    expect(f.readLocal("gates.env").toString()).not.toMatch(
      /VERIFIED|PASSED|FULL_GATES|REMOTE_GATES/u,
    );
  });

  it.each(["implicit", "proof", "duplicate", "admin"])(
    "refuses the %s selector without effects",
    (fault) => {
      const f = readyFixture();
      const args =
        fault === "implicit"
          ? f.args.slice(0, -1)
          : [
              ...f.args,
              fault === "proof"
                ? "--for-proof"
                : fault === "admin"
                  ? "--current-workflow"
                  : "--ready-review",
            ];
      const gate = f.readLocal("gates.env");
      expect(f.run("prepare-workflow-successor", args).status).not.toBe(0);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
      f.expectSnapshot(f.files);
      expect(f.readLocal("gates.env")).toEqual(gate);
    },
  );

  it.each([
    "preparation head",
    "metadata head",
    "review head",
    "review verdict",
    "review mode",
    "correction",
    "pending proof",
    "symlink",
    "unsigned",
    "hosted alias",
    "completed alias",
  ])("refuses changed READY %s authority", (fault) => {
    const f = readyFixture();
    const args = [...f.args];
    if (fault === "preparation head") {
      f.writeLocal(
        "prep-context.env",
        f.readLocal("prep-context.env").toString().replace(f.head, f.source),
      );
    }
    if (fault === "metadata head") {
      f.writeLocal("pr-meta.env", f.readLocal("pr-meta.env").toString().replace(f.head, f.source));
    }
    if (fault === "review head" || fault === "review verdict") {
      const review = JSON.parse(f.readLocal("review.json").toString());
      if (fault === "review head") {
        review.pr.headSha = f.source;
      } else {
        review.recommendation = "NEEDS WORK";
      }
      f.writeLocal("review.json", JSON.stringify(review));
      args[args.indexOf("--expected-review") + 1] = f.prepGit(
        "hash-object",
        "--no-filters",
        f.local("review.json"),
      );
    }
    if (fault === "review mode") {
      f.writeLocal("review-mode.env", "REVIEW_MODE=main\n");
    }
    if (fault === "correction") {
      f.writeLocal("correction-review.json", "{}\n");
    }
    if (fault === "pending proof") {
      f.writeLocal("pending-proof-acceptance.json", "{}\n");
    }
    if (fault === "symlink") {
      unlinkSync(f.local("review.json"));
      symlinkSync(f.local("pr-meta.json"), f.local("review.json"));
    }
    if (fault === "unsigned") {
      f.prepGit("-c", "commit.gpgsign=false", "commit", "--amend", "--no-edit");
      const unsigned = f.prepGit("rev-parse", "HEAD");
      f.git(f.repo, "update-ref", "refs/heads/topic", unsigned);
      for (const name of Object.keys(f.files)) {
        f.writeLocal(name, f.readLocal(name).toString().replaceAll(f.head, unsigned));
      }
      args[args.indexOf("--expected-head") + 1] = unsigned;
      args[args.indexOf("--expected-hosted-head") + 1] = unsigned;
      args[args.indexOf("--expected-review") + 1] = f.prepGit(
        "hash-object",
        "--no-filters",
        f.local("review.json"),
      );
    }
    if (fault === "hosted alias") {
      args[args.indexOf("--expected-hosted-head") + 1] = f.source;
    }
    if (fault === "completed alias") {
      const alias = f.prepGit(
        "commit-tree",
        "-S",
        f.tree,
        "-p",
        f.head,
        "-m",
        "Same-tree completed alias",
      );
      f.writeLocal(
        "prep.env",
        f
          .readLocal("prep.env")
          .toString()
          .replace(`LOCAL_PREP_HEAD_SHA=${f.head}`, `LOCAL_PREP_HEAD_SHA=${alias}`),
      );
    }
    const gate = f.readLocal("gates.env");
    const result = f.run("prepare-workflow-successor", args);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(gate);
    expect(f.git(f.repo, "rev-parse", "topic")).toBe(
      fault === "unsigned" ? f.prepGit("rev-parse", "HEAD") : f.head,
    );
  });

  it.each(["auto", "queue", "unknown", "closed", "changed head"])(
    "refuses a live %s observation without treating missing authority as absence",
    (fault) => {
      const f = readyFixture();
      const live: Record<string, unknown> = {
        id: "PR_fixture",
        number: 42,
        url: "https://github.com/fixture/repo/pull/42",
        state: "OPEN",
        headRefOid: f.head,
        baseRefName: "main",
        isDraft: false,
        mergeCommit: null,
        autoMergeRequest: null,
        isInMergeQueue: false,
        isMergeQueueEnabled: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      };
      if (fault === "auto") {
        live.autoMergeRequest = { mergeMethod: "SQUASH" };
      }
      if (fault === "queue") {
        live.isInMergeQueue = true;
      }
      if (fault === "unknown") {
        delete live.isInMergeQueue;
      }
      if (fault === "closed") {
        live.state = "CLOSED";
      }
      if (fault === "changed head") {
        live.headRefOid = f.source;
      }
      mkdirSync(join(f.repo, ".local"), { recursive: true });
      writeFileSync(join(f.repo, ".local/merge-live.json"), JSON.stringify(live));
      const gate = f.readLocal("gates.env");
      const result = f.run("prepare-workflow-successor", f.args);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
      expect(f.readLocal("gates.env")).toEqual(gate);
      f.expectSnapshot(f.files);
    },
  );

  it.each(["archive", "before CAS", "after CAS", "lock race"] as const)(
    "retains source and fails closed on %s interruption",
    (phase) => {
      const f = readyFixture();
      const gate = f.readLocal("gates.env");
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      if (phase === "archive") {
        writeFileSync(
          join(f.root, "bin/cp"),
          `#!/bin/sh
if [ "$#" -eq 3 ] && [ "$1" = -p ] && [ "$2" = .local/pr-meta.json ]; then
  case "$3" in
    .local/prep-evidence.*/)
      echo 'fixture READY metadata archive interruption' >&2
      exit 74 ;;
  esac
fi
command -p cp "$@"
`,
          { mode: 0o700 },
        );
      }
      const extra = phase === "archive" ? {} : gitFault(f, phase);
      const result = f.run("prepare-workflow-successor", f.args, extra);
      expectExit(result, 1);
      if (phase === "archive") {
        expect(result.stderr).toContain("fixture READY metadata archive interruption");
        expect(f.readLocal("gates.env")).toEqual(gate);
      } else {
        const reached = readFileSync(join(f.root, "fault-reached"), "utf8");
        if (phase === "lock race") {
          const trace = JSON.parse(reached);
          expect(trace.transactionExit).toBeGreaterThan(0);
          expect(trace.replacement).not.toBe(trace.admitted);
          expect(f.git(f.repo, "rev-parse", lockRef)).toBe(trace.replacement);
        } else {
          expect(reached).toBe(phase);
        }
        f.expectAbsent("gates.env");
      }
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      expect(f.readLocal(`${archives[0]}/gates.env`)).toEqual(gate);
      const expectRetained = () => {
        f.expectSnapshot(f.files);
        expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
        expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.head);
      };
      expectRetained();
      const next = f.git(f.repo, "rev-parse", bindingRef);
      if (phase !== "after CAS") {
        expect(next).toBe(f.binding);
        return;
      }
      expect(next).not.toBe(f.binding);
      expect(JSON.parse(f.git(f.repo, "show", `${next}:binding.json`))).toMatchObject({
        version: 3,
        predecessor: f.binding,
        source: f.current,
        continuation: {
          reviewKind: "ready",
          head: f.head,
          tree: f.tree,
          hostedHead: f.head,
          review: f.review,
        },
      });
      const retry = f.run("prepare-workflow-successor", f.args);
      expectExit(retry, 1);
      expect(retry.stderr).toContain("Workflow successor identity changed");
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(next);
      f.expectAbsent("gates.env");
      expectRetained();
    },
  );
});

describePosix("correction-only workflow succession", () => {
  it.each([false, true])(
    "preserves signed correction and alias authority, baseline=%s",
    (baseline) => {
      const f = fixture(baseline);
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      expectExit(f.transition(), 0);
      f.unchanged();
      f.expectAbsent("gates.env", "prepare-push-result.env", "prepare-sync-result.env");
      const next = f.git(f.repo, "rev-parse", bindingRef);
      const record = JSON.parse(f.git(f.repo, "show", `${next}:binding.json`));
      expect(record).toMatchObject({
        version: 2,
        predecessor: f.binding,
        source: f.current,
        continuation: { head: f.head, tree: f.tree, hostedHead: f.hosted, review: f.review },
      });
      expect(f.git(f.repo, "rev-parse", `${next}^@`).split("\n")).toEqual([
        f.binding,
        f.current,
        f.head,
        f.hosted,
      ]);
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      for (const name of previousArchives) {
        if (name.startsWith("prep-evidence.")) {
          expect(existsSync(f.local(name))).toBe(true);
        }
      }
      const [archive] = archives;
      expect(readFileSync(f.local(`${archive}/gates.env`)).equals(f.originalGate)).toBe(true);
      expect(readFileSync(f.local(`${archive}/prep.env`)).equals(f.readLocal("prep.env"))).toBe(
        true,
      );
      for (const command of ["prepare-push", "prepare-sync-head", "merge-verify"]) {
        const denied = f.run(command);
        expect(denied.status, denied.stdout + denied.stderr).not.toBe(0);
        expect(denied.stdout + denied.stderr).toContain("gates.env");
        expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      }
      f.unchanged();
      expectExit(f.run("prepare-gates"), 0);
      f.unchanged();
      const gates = f.readLocal("gates.env").toString();
      expect(gates).toContain(`HOSTED_GATES_TARGET_HEAD_SHA=${f.hosted}\n`);
      expect(gates).not.toMatch(/VERIFIED|PASSED|FULL_GATES|REMOTE_GATES/u);
      expectExit(f.run("prepare-push"), 0);
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
      expect(f.prepGit("hash-object", "--no-filters", f.local("correction-review.json"))).toBe(
        f.review,
      );
      expect(f.readLocal("prep.env").toString()).toContain(`LOCAL_PREP_HEAD_SHA=${f.head}\n`);
      expect(f.readLocal("prep.env").toString()).toContain(`PREP_HEAD_SHA=${f.hosted}\n`);
      expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(next);
      expectExit(verifyPublishedMerge(f, f.hosted), 0);
      expect(f.readLocal("merge-check-target").toString()).toBe(`${f.hosted}\n`);
      console.info("successor authority proof", {
        outcome: "allowed",
        baseline,
        predecessor: f.binding,
        successor: next,
        local: f.head,
        hosted: f.hosted,
        gateTarget: f.hosted,
        mergeChecksTarget: f.readLocal("merge-check-target").toString().trim(),
      });
    },
  );

  it("refuses the final binding write after admitted operation ownership is replaced", () => {
    const f = fixture();
    const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
    const result = f.transition(gitFault(f, "lock race"));
    const trace = JSON.parse(readFileSync(join(f.root, "fault-reached"), "utf8"));
    expect(trace.transactionExit).not.toBe(0);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(trace.replacement).not.toBe(trace.admitted);
    expect(f.git(f.repo, "rev-parse", lockRef)).toBe(trace.replacement);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    f.unchanged();
    f.expectAbsent("gates.env");
    const archives = readdirSync(join(f.worktree, ".local")).filter(
      (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
    );
    expect(archives).toHaveLength(1);
    expect(readFileSync(f.local(`${archives[0]}/gates.env`)).equals(f.originalGate)).toBe(true);
    expect(readFileSync(f.local(`${archives[0]}/prep.env`)).equals(f.readLocal("prep.env"))).toBe(
      true,
    );
    console.info("successor authority proof", {
      outcome: "replaced-lock-refused",
      ...trace,
      wrapperExit: result.status,
      retainedBinding: f.git(f.repo, "rev-parse", bindingRef),
      retainedLock: f.git(f.repo, "rev-parse", lockRef),
    });
  });

  it.each([
    "binding",
    "from",
    "to",
    "head",
    "tree",
    "review",
    "hosted",
    "mode",
    "capture",
    "pending",
    "lock",
  ])("refuses %s drift before retiring qualification", (fault) => {
    const f = fixture();
    const overrides: Parameters<typeof f.args>[0] = {};
    const key = (
      {
        binding: "--expected-binding",
        from: "--from-workflow",
        to: "--to-workflow",
        head: "--expected-head",
        tree: "--expected-tree",
        review: "--expected-review",
        hosted: "--expected-hosted-head",
      } as Record<string, string>
    )[fault];
    if (key) {
      Object.assign(overrides, { [key]: f.incoming });
    }
    if (fault === "mode") {
      f.writeLocal(
        "prep-context.env",
        f
          .readLocal("prep-context.env")
          .toString()
          .replace("PREP_REVIEW_MODE=correction", "PREP_REVIEW_MODE=ready"),
      );
    }
    if (fault === "capture") {
      f.writeLocal("merge-output.log", "");
    }
    if (fault === "pending") {
      f.writeLocal("gates.env", "PENDING_CRABBOX_RUN_ID=123\n");
    }
    if (fault === "lock") {
      f.git(f.repo, "update-ref", lockRef, f.head);
    }
    const gate = f.readLocal("gates.env");
    const result = f.run("prepare-workflow-successor", f.args(overrides));
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env").equals(gate)).toBe(true);
    expect(f.prepGit("rev-parse", "HEAD")).toBe(f.head);
  });

  it.each(["before invalidation", "before CAS", "after CAS", "race"] as const)(
    "retains authority through %s interruption",
    (phase) => {
      const f = fixture();
      let extra: NodeJS.ProcessEnv;
      if (phase === "before invalidation") {
        const realRm = spawnSync("sh", ["-c", "command -v rm"], {
          env: f.env,
          encoding: "utf8",
        }).stdout.trim();
        writeFileSync(
          join(f.root, "bin/rm"),
          `#!/bin/sh\nif [ "$1" = .local/gates.env ]; then exit 74; fi\nexec '${realRm}' "$@"\n`,
          { mode: 0o700 },
        );
        extra = {};
      } else {
        extra = gitFault(f, phase);
      }
      const result = f.transition(extra);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      if (phase !== "before invalidation") {
        expect(readFileSync(join(f.root, "fault-reached"), "utf8")).toBe(phase);
      }
      f.unchanged();
      expect(existsSync(f.local("gates.env"))).toBe(phase === "before invalidation");
      const next = f.git(f.repo, "rev-parse", bindingRef);
      if (phase === "after CAS") {
        expect(JSON.parse(f.git(f.repo, "show", `${next}:binding.json`))).toMatchObject({
          predecessor: f.binding,
          source: f.current,
        });
      } else {
        expect(next).toBe(phase === "race" ? f.head : f.binding);
      }
      expect(
        readdirSync(join(f.worktree, ".local")).some((name) => name.startsWith("prep-evidence.")),
      ).toBe(true);
    },
  );

  it("rejects generic/current-workflow switches and duplicate selectors at the actual entrypoint", () => {
    const f = fixture();
    for (const args of [
      f.args().slice(0, -1),
      [...f.args(), "--current-workflow"],
      [...f.args().slice(0, -2), "--expected-head", f.head],
    ]) {
      expectExit(f.run("prepare-workflow-successor", args), 2);
    }
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    f.unchanged();
  });
});
