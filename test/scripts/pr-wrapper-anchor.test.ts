import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANCHOR_PREFIX, withDependencyCacheLock } from "../../scripts/pr-lib/cache-lifetime.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";
import {
  REVIEWED_HEAD,
  REVIEWED_PR,
  validReview,
  writeReviewArtifacts,
} from "./pr-review-artifact-fixture.js";
import { createPrWrapperFixtures } from "./pr-wrapper-fixture.js";
import { delegatingGitFixture, linkPrWrapperDependencies } from "./pr-wrapper.test-support.js";

const {
  runCommand,
  writeExecutable,
  readScript,
  jsonLines,
  matchingEntries,
  anchorSubstitutionNotice,
  unanchoredWrapperFixture,
  makeMismatchedWrapperRepo,
  runWrapper,
  resolveCommand,
  seedReadyReview,
  parkCanonicalOffAnchor,
  materializeAnchor,
  collectFinishedDependencies,
} = createPrWrapperFixtures();
const itPosix = process.platform === "win32" ? it.skip : it;

describe("scripts/pr wrappers", () => {
  itPosix.each(["linked", "anchor reentry"])(
    "rejects foreign recovery origins before %s bootstrap or cleanup",
    (route) => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
      withDependencyCacheLock(cache, () => {});
      const database = join(cache, "lifetime.sqlite");
      const before = readFileSync(database);
      const marker = join(fixture.root, "foreign-helper-executed");
      const helper = "scripts/pr-lib/cache-lifetime.mjs";
      fixture.write(
        helper,
        `${readScript(join(fixture.canonical, helper))}\n(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "foreign helper");\n`,
      );
      fixture.commit([helper], true);
      parkCanonicalOffAnchor(fixture);
      const args = [
        "dependency-cache-recover",
        join(fixture.root, "unused-plan.json"),
        "--plan-sha256",
        "0".repeat(64),
        "--confirmed-operator-recovery",
      ];
      for (const origin of [
        join(fixture.root, "origin.git"),
        "https://github.com/fixture/repo.git",
      ]) {
        fixture.git(fixture.canonical, ["remote", "set-url", "origin", origin]);
        const anchors = matchingEntries(fixture.root, ANCHOR_PREFIX);
        const rejected =
          route === "linked"
            ? runWrapper(fixture, args, "linked")
            : runCommand(
                "/bin/bash",
                [
                  "-c",
                  `
set -e
anchor=$(mktemp -d "$TMPDIR/openclaw-pr-anchor-v3.$$.XXXXXX")
mkdir "$anchor/scripts"
cp "$1/scripts/pr" "$anchor/scripts/pr"
export OPENCLAW_PR_ANCHOR_REPO_ROOT="$1"
export OPENCLAW_PR_ANCHOR_CREATOR_PID=$$
export OPENCLAW_PR_ANCHOR_FD=9
exec 9<"$anchor"
shift
exec "$anchor/scripts/pr" "$@"
`,
                  "--",
                  fixture.canonical,
                  ...args,
                ],
                fixture.env,
                fixture.canonical,
              );
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain("requires the official OpenClaw repository origin");
        expect(existsSync(marker)).toBe(false);
        expect(readFileSync(database)).toEqual(before);
        expect(existsSync(join(cache, ".metadata-lock"))).toBe(false);
        const created = matchingEntries(fixture.root, ANCHOR_PREFIX).filter(
          (name) => !anchors.includes(name),
        );
        expect(created).toHaveLength(route === "linked" ? 0 : 1);
        for (const name of created) {
          expect(existsSync(join(fixture.root, name, ".pr-bootstrap"))).toBe(false);
        }
      }
    },
  );

  itPosix("keeps literal paths and empty fields in distinct wrapper inventories", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    const literal = "scripts/a [1].txt";
    fixture.write(literal, "literal", fixture.linked);
    fixture.write(inventory, `${literal}\npackage.json\n`, fixture.linked);
    fixture.commit([inventory, literal], false, fixture.linked);
    fixture.write("scripts/a 1.txt", "glob match", fixture.linked);
    fixture.write(inventory, "package.json\n\nscripts/lib/plain-gh.sh\n");
    fixture.commit([inventory], true);

    const trace = join(fixture.root, "inventory.trace");
    const result = runWrapper(fixture, ["--dev-wrapper", "workspace", "123"], "linked", {
      env: { ...fixture.env, GIT_TRACE2_EVENT: trace },
    });
    expect(result.status, result.stderr).toBe(0);
    const scans = jsonLines(trace).filter(
      ({ event, argv }) =>
        event === "start" &&
        argv.includes("ls-tree") &&
        argv.includes("-t") &&
        argv.includes(join(fixture.linked, "scripts")),
    );
    expect(scans.map(({ argv }) => argv.slice(argv.indexOf("--") + 1))).toEqual([
      ["scripts/pr", "scripts/pr-lib", literal, "package.json"],
      ["scripts/pr", "scripts/pr-lib", "package.json", "", "scripts/lib/plain-gh.sh"],
    ]);
  });

  it("runs a mismatched advisory wrapper locally with an explicit developer opt-in", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const cliResult = runWrapper(fixture, ["--dev-wrapper", "ci-dispatch", "123"], "linked");
    expect(cliResult.status, `${cliResult.stderr}\n${cliResult.stdout}`).toBe(0);
    expect(cliResult.stdout).toContain("local wrapper executed");
    expect(cliResult.stderr).toContain(
      `WARNING: running local scripts/pr revision ${fixture.localRevision} via dev-wrapper opt-in.`,
    );
    expect(cliResult.stderr).toContain("subcommand 'ci-dispatch' is classified advisory.");
    expect(cliResult.stderr).toContain("landing subcommands remain refused");

    const envResult = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...fixture.env, OPENCLAW_PR_DEV_WRAPPER: "1" },
    });
    expect(envResult.status, `${envResult.stderr}\n${envResult.stdout}`).toBe(0);
    expect(envResult.stdout).toContain("local wrapper executed");
    expect(envResult.stderr).toContain("subcommand 'ci-dispatch' is classified advisory.");
  });

  it.each([
    { command: "prepare-run", parked: false },
    ...["prepare-run", "prepare-baseline-refresh", "prepare-baseline-successor"].map((command) => ({
      command,
      parked: true,
    })),
  ])(
    "routes mismatched $command through the trusted wrapper (parked=$parked)",
    ({ command, parked }) => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      seedReadyReview(fixture);
      if (parked) {
        parkCanonicalOffAnchor(fixture);
      }
      const trace = join(fixture.root, "revisions.trace");
      const args = [...(parked ? [] : ["--dev-wrapper"]), command, "123"];
      const result = runWrapper(fixture, args, "linked", {
        env: { ...fixture.env, GIT_TRACE2_EVENT: trace },
      });
      expect(result.status).toBe(1);
      const canonical = realpathSync(fixture.canonical);
      const scans = jsonLines(trace).filter(
        ({ event, argv }) => event === "start" && argv.includes("ls-tree") && argv.includes("-t"),
      );
      const canonicalScans = scans.filter(
        ({ argv }) => argv.includes(canonical) && argv.includes("HEAD"),
      );
      expect(canonicalScans).toHaveLength(1);
      const scansAt = (dir: string) =>
        scans.filter(({ argv }) => argv.includes(join(dir, "scripts")));
      const anchor = fixture.gitText(["rev-parse", "refs/remotes/origin/main"]);
      const revisions = scansAt(fixture.linked).map(({ argv }) => argv[argv.indexOf("--") - 1]);
      expect(revisions).toEqual([fixture.localRevision, anchor]);
      expect(scansAt(canonical)).toHaveLength(parked ? 0 : 2);
      expect(result.stderr).toContain(
        parked
          ? "running wrapper code materialized from the refs/remotes/origin/main trust anchor"
          : anchorSubstitutionNotice(fixture.canonical),
      );
      expect(result.stderr).toContain(
        "scripts/pr prepare and merge commands only support PRs targeting main; PR #123 targets not-main.",
      );
      if (parked) {
        expect(result.stderr).not.toContain("Refusing to silently substitute");
      } else {
        expect(result.stderr).toContain(
          `subcommand '${command}' is classified landing; dev-wrapper opt-in is unavailable.`,
        );
        expect(result.stdout).not.toContain("local wrapper executed");
      }
    },
  );

  itPosix("runs workspace when the optional timing reader is closed", async ({ signal }) => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const child = spawn(
      "/bin/bash",
      [
        "-c",
        'IFS= read -r ready && exec "$@"',
        "--",
        "/bin/bash",
        join(fixture.canonical, "scripts/pr"),
        "workspace",
        "123",
      ],
      {
        cwd: fixture.canonical,
        env: { ...fixture.env, OPENCLAW_PR_PHASE_TIMINGS: "1", LC_ALL: "C" },
        signal,
        stdio: "pipe",
      },
    );
    const ended = once(child, "close");
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.destroy();
    child.stdin.end("\n");

    const [status, exitSignal] = await ended;
    expect(status, String(exitSignal)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      canonicalRoot: realpathSync(fixture.canonical),
      worktree: join(realpathSync(fixture.canonical), ".worktrees/pr-123"),
    });
  });

  it("substitutes the canonical wrapper for a stale-base worktree once main moves the wrapper", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const stale = join(fixture.root, "stale");
    const baseline = fixture.gitText(["rev-parse", "main"]);
    fixture.git(fixture.canonical, ["worktree", "add", "-b", "stale-feature", stale, baseline]);

    fixture.write("scripts/pr-lib/gates.sh", 'ci_dispatch() { echo "canonical v2 executed"; }\n');
    fixture.commit(["scripts/pr-lib/gates.sh"], true);

    const result = runCommand(
      join(stale, "scripts", "pr"),
      ["ci-dispatch", "123"],
      { ...fixture.env, OPENCLAW_PR_PHASE_TIMINGS: "1", LC_ALL: "C" },
      stale,
    );
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).not.toContain("openclaw-pr-timing");
    const phases = Array.from(
      result.stderr.matchAll(/^openclaw-pr-timing phase=(\S+) seconds=\d+\.\d{3}$/gm),
      ([, phase]) => phase,
    ).filter((phase): phase is string => phase !== undefined);
    const expected = [
      "workflow-selection",
      "wrapper-selection",
      "wrapper-verify",
      "dependency-handoff",
    ];
    const beforeSubstitution = result.stderr.split(anchorSubstitutionNotice(fixture.canonical))[0];
    expect(
      beforeSubstitution?.match(/^openclaw-pr-timing phase=wrapper-selection seconds=/gm),
    ).toHaveLength(2);
    expect([...new Set(phases)].filter((phase) => expected.includes(phase))).toEqual(expected);
    expect(result.stdout).toContain("canonical v2 executed");
    expect(result.stderr).toContain(anchorSubstitutionNotice(fixture.canonical));
    expect(result.stderr).not.toContain("Refusing to silently substitute");
  });

  function useLegacyBootstrapParent(
    fixture: ReturnType<typeof makeMismatchedWrapperRepo>,
    beforeHandoff = "",
  ) {
    const legacyPrepare = [
      "pr_prepare_bootstrap() {",
      "  local anchor selection record revision",
      '  anchor=$(cd -P -- "$1" && pwd -P) || return 1',
      '  [ -z "$pr_bootstrap_anchor" ] || [ "$pr_bootstrap_anchor" = "$anchor" ] || return 1',
      '  pr_bootstrap_anchor="$anchor"',
      '  pr_bootstrap_root="$anchor/.pr-bootstrap"',
      '  if [ ! -e "$pr_bootstrap_root" ] && [ ! -L "$pr_bootstrap_root" ]; then',
      '    selection=$(pr_batch_wrapper_git bootstrap-source "$canonical_repo_root" "" "${2:-${PR_WORKFLOW_SOURCE_REVISION:-}}") || return 1',
      "    IFS=$'\t' read -r revision record <<< \"$selection\"",
      '    pr_batch_wrapper_git bootstrap-owner "$canonical_repo_root" "$anchor" "$$" || return 1',
      '    mkdir -m 700 "$pr_bootstrap_root" || return 1',
      '    pr_git -C "$canonical_repo_root" archive "$revision" -- "${pr_bootstrap_components[@]}" > "$pr_bootstrap_root/source.tar" || return 1',
      '    tar -xf "$pr_bootstrap_root/source.tar" -C "$pr_bootstrap_root" || return 1',
      '    rm "$pr_bootstrap_root/source.tar"',
      '    printf \'%s\' "$record" > "$pr_bootstrap_root/source.json" || return 1',
      '    chmod 400 "$pr_bootstrap_root/source.json" || return 1',
      '    pr_bootstrap_revision="$revision"',
      "  fi",
      "  pr_verify_bootstrap",
      "}",
    ].join("\n");
    const path = "scripts/pr";
    const anchoredExport =
      'if pr_time_phase wrapper-export "${pr_exporter_command[@]}" "$pr_bootstrap_root/$pr_exporter_path" "$GIT_EXEC" \\\n' +
      '            "$anchor_git_root" "$anchor_commit" "$anchor_exec_dir" "${anchor_components[@]}"; then';
    const wrapper = readScript(join(fixture.linked, path));
    expect(wrapper).toContain(anchoredExport);
    const source = wrapper
      .replace(/pr_prepare_bootstrap\(\) \{[\s\S]*?\n\}/u, () => legacyPrepare)
      .replace(
        / {2}local components=\([\s\S]*?(?= {2}pr_bootstrap_revision="\$revision")/u,
        '  pr_batch_wrapper_git verify "$canonical_repo_root" "$revision" "$pr_bootstrap_root" "${pr_bootstrap_components[@]}" || return 1\n',
      )
      .replace(
        anchoredExport,
        'if pr_git -C "$anchor_git_root" archive "$anchor_commit" -- "${anchor_components[@]}" > "$anchor_exec_dir/anchor.tar" &&\n' +
          '            tar -xf "$anchor_exec_dir/anchor.tar" -C "$anchor_exec_dir"; then\n' +
          '            rm "$anchor_exec_dir/anchor.tar"',
      )
      .replace(
        '            OPENCLAW_PR_ANCHOR_REPO_ROOT="$canonical_repo_root" \\\n',
        `${beforeHandoff}\n            OPENCLAW_PR_ANCHOR_REPO_ROOT="$canonical_repo_root" \\\n`,
      );
    fixture.write(path, source, fixture.linked);
    fixture.commit([path], false, fixture.linked);
    parkCanonicalOffAnchor(fixture);
  }

  itPosix("completes a verified legacy bootstrap before entering the current child", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    useLegacyBootstrapParent(fixture);
    const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...fixture.env, OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stdout).toContain("canonical wrapper executed");
  });

  itPosix(
    "completes the historical parent's bootstrap from main while preparing an earlier workflow",
    () => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      seedReadyReview(fixture);
      const args = ["prepare-init", "123"];
      const reachedPrepare = "PR #123 targets not-main";
      const initial = runWrapper(fixture, ["review-guard", "123"], "canonical");
      expect(initial.status, initial.stdout + initial.stderr).toBe(0);
      const binding = "refs/openclaw/pr-workflow-bindings/123";
      const retained = fixture.gitText(["rev-parse", binding]);
      const selected = fixture.gitText(["rev-parse", "main"]);
      expect(JSON.parse(fixture.gitText(["show", `${retained}:binding.json`])).source).toBe(
        selected,
      );

      const exporter = "scripts/pr-lib/export-tree.sh";
      fixture.write(
        exporter,
        readScript(join(fixture.canonical, exporter)) + "\n# Later main revision.\n",
      );
      fixture.commit([exporter], true);
      useLegacyBootstrapParent(
        fixture,
        'pr_git -C "$canonical_repo_root" show "$pr_bootstrap_revision:scripts/pr-lib/export-tree.py" > "$pr_bootstrap_root/scripts/pr-lib/export-tree.py"',
      );
      const result = runWrapper(fixture, args);
      expect(result.stderr).toContain("running wrapper code materialized from");
      expect(result.stderr).toContain(reachedPrepare);
      expect(fixture.gitText(["rev-parse", binding])).toBe(retained);
      collectFinishedDependencies(fixture);
      expect(matchingEntries(fixture.root, ANCHOR_PREFIX)).toEqual([]);
    },
  );

  itPosix.each([
    [
      "changed component",
      'printf changed >> "$anchor_exec_dir/.pr-bootstrap/scripts/windows-cmd-helpers.mjs"',
    ],
    ["missing component", 'rm "$anchor_exec_dir/.pr-bootstrap/scripts/windows-cmd-helpers.mjs"'],
    [
      "invalid exporter",
      'printf invalid > "$anchor_exec_dir/.pr-bootstrap/scripts/pr-lib/export-tree.py"',
    ],
    [
      "symlink exporter",
      'ln -s "$anchor_exec_dir/scripts/pr-lib/export-tree.py" "$anchor_exec_dir/.pr-bootstrap/scripts/pr-lib/export-tree.py"',
    ],
    [
      "changed provenance",
      'chmod 600 "$anchor_exec_dir/.pr-bootstrap/source.json"; printf \'{}\' > "$anchor_exec_dir/.pr-bootstrap/source.json"; chmod 400 "$anchor_exec_dir/.pr-bootstrap/source.json"',
    ],
    ["unexpected entry", 'printf extra > "$anchor_exec_dir/.pr-bootstrap/extra"'],
    ["missing creator descriptor", "exec 9>&-"],
  ])("retains a legacy bootstrap with %s before adding its exporter", (fault, mutation) => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    useLegacyBootstrapParent(fixture, mutation);
    const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...fixture.env, OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" },
    });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stdout).not.toContain("canonical wrapper executed");
    const anchors = matchingEntries(fixture.root, ANCHOR_PREFIX);
    expect(anchors).toHaveLength(1);
    const bootstrap = join(fixture.root, anchors[0]!, ".pr-bootstrap");
    const exporter = join(bootstrap, "scripts/pr-lib/export-tree.py");
    if (fault === "invalid exporter") {
      expect(readScript(exporter)).toBe("invalid");
    } else if (fault === "symlink exporter") {
      expect(lstatSync(exporter).isSymbolicLink()).toBe(true);
    } else {
      expect(existsSync(exporter)).toBe(false);
    }
    const component = join(bootstrap, "scripts/windows-cmd-helpers.mjs");
    if (fault === "missing component") {
      expect(existsSync(component)).toBe(false);
    }
    if (fault === "changed component") {
      expect(readScript(component)).toMatch(/changed$/u);
    }
    if (fault === "changed provenance") {
      expect(readScript(join(bootstrap, "source.json"))).toBe("{}");
    }
    if (fault === "unexpected entry") {
      expect(readScript(join(bootstrap, "extra"))).toBe("extra");
    }
  });

  itPosix.each([
    "scripts/pr-lib/cache-lifetime.mjs",
    "scripts/pr-lib/materialized-anchor.mjs",
    "scripts/windows-cmd-helpers.mjs",
  ])("never imports a committed rejected parent helper: %s", (helper) => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const marker = join(fixture.root, "rejected-helper-executed");
    fixture.write(
      helper,
      `import { writeFileSync as recordRejected } from "node:fs"; recordRejected(${JSON.stringify(marker)}, "bad");\n${readScript(join(fixture.linked, helper))}`,
      fixture.linked,
    );
    fixture.commit([helper], false, fixture.linked);
    expect(fixture.gitText(["rev-parse", "HEAD:scripts/pr"], fixture.linked)).toBe(
      fixture.gitText(["rev-parse", "refs/remotes/origin/main:scripts/pr"]),
    );
    parkCanonicalOffAnchor(fixture);
    const result = runWrapper(fixture, ["ls"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(existsSync(marker)).toBe(false);
  });

  itPosix("retains without caller cleanup when trusted main lacks the bootstrap closure", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const marker = join(fixture.root, "unqualified-cleanup-executed");
    const cleanup = "scripts/pr-lib/materialized-anchor.mjs";
    fixture.write(
      cleanup,
      `import { writeFileSync as recordRejected } from "node:fs"; recordRejected(${JSON.stringify(marker)}, "bad");\n${readScript(join(fixture.linked, cleanup))}`,
      fixture.linked,
    );
    fixture.commit([cleanup], false, fixture.linked);
    const missing = "scripts/pr-lib/cache-lifetime.mjs";
    rmSync(join(fixture.canonical, missing));
    fixture.commit(["-u", missing], true);
    parkCanonicalOffAnchor(fixture);
    const result = runWrapper(fixture, ["ls"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Bootstrap closure unavailable");
    expect(result.stderr).toContain("retaining");
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  itPosix("rejects selected archive paths overlapping the independent bootstrap root", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const reserved = ".pr-bootstrap/replacement.mjs";
    mkdirSync(dirname(join(fixture.canonical, reserved)), { recursive: true });
    fixture.write(reserved, 'throw new Error("must not extract");\n');
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    fixture.write(inventory, `${readScript(join(fixture.canonical, inventory))}.pr-bootstrap\n`);
    fixture.commit([reserved, inventory], true);
    parkCanonicalOffAnchor(fixture);
    const result = runWrapper(fixture, ["ls"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Selected source overlaps the reserved bootstrap directory");
    expect(result.stderr).not.toContain("must not extract");
    collectFinishedDependencies(fixture);
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toHaveLength(0);
  });

  itPosix("reauthenticates parent cleanup after a failed selected extraction", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    parkCanonicalOffAnchor(fixture);
    const attempted = join(fixture.root, "cleanup-called");
    writeExecutable(
      join(fixture.bin, "node"),
      `#!/bin/sh\ncase "$1:$2" in */materialized-anchor.mjs:retire-created) touch '${attempted}'; exit 1 ;; esac\nexec '${requireNodeTool("node")}' "$@"\n`,
    );
    writeExecutable(
      join(fixture.bin, "bash"),
      `#!/bin/sh
case "$2:$*" in */export-tree.sh:*" scripts/pr-lib "*)
  printf '\\n' >> "$6/.pr-bootstrap/scripts/pr-lib/cache-lifetime.mjs"
  exit 9 ;;
esac
exec '${resolveCommand("bash")}' "$@"
`,
    );
    const result = runWrapper(fixture, ["ls"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Bootstrap changed during selected extraction");
    expect(result.stderr).toContain("cannot be authenticated");
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toHaveLength(1);
    expect(existsSync(attempted)).toBe(false);
  });

  itPosix("preserves selected shell and Node Git across a legacy extracted wrapper handoff", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    fixture.write(
      "scripts/pr",
      [
        "#!/bin/bash",
        "set -euo pipefail",
        "# OPENCLAW_PR_ANCHOR_REPO_ROOT",
        "export PR_TEST_GIT_PHASE=shell",
        "git --version >/dev/null",
        "export PR_TEST_GIT_PHASE=node",
        'node -e \'require("node:child_process").execFileSync("git", ["--version"], { stdio: "ignore" })\'',
        "printf 'legacy wrapper completed\\n'",
        "",
      ].join("\n"),
    );
    // This authoritative revision predates the native exporter. The new
    // parent must use only the historical helper available at that revision.
    const nativeExporter = "scripts/pr-lib/export-tree.sh";
    rmSync(join(fixture.canonical, nativeExporter));
    fixture.commit(["scripts/pr", nativeExporter], true);
    parkCanonicalOffAnchor(fixture);

    const { selected, calls, env } = delegatingGitFixture(fixture.root, fixture.env);
    const run = (path: string) =>
      runWrapper(fixture, ["ls"], "linked", { env: { ...env, PATH: path } });
    const result = run(env.PATH);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toBe("legacy wrapper completed\n");
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(readScript(calls)).toContain("shell --version\n");
    expect(readScript(calls)).toContain("node --version\n");
    const adapters = matchingEntries(fixture.root, "openclaw-pr-git.");
    expect(adapters).toHaveLength(1);
    const adapter = join(fixture.root, adapters[0]!);
    expect(lstatSync(join(adapter, "git")).isFile()).toBe(true);
    expect(readScript(join(adapter, "git"))).toContain("exec '");
    expect(readScript(join(adapter, "git"))).not.toBe(readScript(selected));

    const reentry = runWrapper(fixture, ["ls"], "linked", {
      env: {
        ...env,
        OPENCLAW_PR_GIT: join(adapter, "git"),
        GIT_EXEC: join(adapter, "git"),
        PATH: `${adapter}${delimiter}${env.PATH}`,
      },
    });
    expect(reentry.status, reentry.stdout + reentry.stderr).toBe(0);
    expect(reentry.stdout).toBe("legacy wrapper completed\n");
    expect(readScript(calls)).not.toContain("recursive selected Git");
  });

  function advanceAnchorReviewDependency(fixture: ReturnType<typeof makeMismatchedWrapperRepo>) {
    const dependency = "scripts/lib/anchor-review-record.mjs";
    cpSync("scripts/lib/record-shared.mjs", join(fixture.canonical, dependency));
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    writeFileSync(
      join(fixture.canonical, inventory),
      `${readScript(join(fixture.canonical, inventory))}${dependency}\n`,
    );
    const helper = join(fixture.canonical, "scripts/pr-lib/review-artifacts.mjs");
    writeFileSync(
      helper,
      readScript(helper).replace("../lib/record-shared.mjs", "../lib/anchor-review-record.mjs"),
    );
    fixture.commit([inventory, dependency, "scripts/pr-lib/review-artifacts.mjs"], true);
  }

  function exportFaultFixture(
    fixture: ReturnType<typeof makeMismatchedWrapperRepo>,
    failure: string,
    phase: "bootstrap" | "selected",
  ) {
    const helper = join(fixture.root, "archive-fault.mjs");
    const readerLog = join(fixture.root, "selected-reader.log");
    const archives = join(fixture.root, "archives.log");
    writeFileSync(
      helper,
      String.raw`
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const [tool, ...args] = process.argv.slice(2);
const env = process.env;
const failure = env.OPENCLAW_TEST_FAILURE;
const phase = env.OPENCLAW_TEST_ARCHIVE_PHASE;
const extracted = env.OPENCLAW_TEST_SELECTED_EXTRACTED;
const backendEnv = { ...env, PATH: env.OPENCLAW_TEST_BACKEND_PATH };
let command;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-C" || args[i] === "-c") { i++; continue; }
  if (/^-(?:C|c)./.test(args[i]) || ["--no-pager", "--literal-pathspecs", "--no-replace-objects"].includes(args[i])) continue;
  command = args[i]; break;
}
const components = tool === "export" ? args.slice(6) : args.includes("--") ? args.slice(args.indexOf("--") + 1) : [];
const componentPhase = components.includes("scripts/pr-lib") ? "selected"
  : components.includes("scripts/pr-lib/cache-lifetime.mjs") ? "bootstrap" : undefined;
let input;
let targeted = false;
let destination;
let extractedPhase;
if (tool === "git") {
  if (command === "ls-tree") {
    // Before extraction these listings also check namespace disjointness and
    // source selection. Fault only the selected extraction's verification.
    targeted = componentPhase === phase && (phase === "bootstrap" || existsSync(extracted));
  } else if (command === "hash-object" && args.includes("--stdin-paths")) {
    input = readFileSync(0);
    const paths = input.toString("utf8").trimEnd().split("\n");
    const bootstrap = paths.every(path => path.includes("/.pr-bootstrap/"));
    const selected = paths.every(path => /\/openclaw-pr-anchor-v3\.[^/]+\//.test(path) && !path.includes("/.pr-bootstrap/"));
    targeted = phase === "bootstrap" ? bootstrap : selected;
  }
} else {
  extractedPhase = componentPhase;
  destination = args[5];
  targeted = extractedPhase === phase;
  appendFileSync(env.OPENCLAW_TEST_ARCHIVES, JSON.stringify({ phase: componentPhase, components }) + "\n");
  if (targeted && failure === "producer failure") process.exit(42);
  if (extractedPhase === "selected") appendFileSync(env.OPENCLAW_TEST_READER_LOG, "started\n");
}
const capture = tool === "git" && (command === "ls-tree" || command === "hash-object");
const result = spawnSync(tool === "git" ? env.OPENCLAW_TEST_GIT : env.OPENCLAW_TEST_BASH, args, {
  env: backendEnv, input, stdio: [input === undefined ? 0 : "pipe", capture ? "pipe" : 1, 2],
});
if (result.stderr) writeFileSync(2, result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) {
  if (result.stdout) writeFileSync(1, result.stdout);
  process.exit(result.status ?? 1);
}
let output = result.stdout;
if (extractedPhase === "selected") writeFileSync(extracted, "selected export completed\n");
if (targeted) {
  if ((tool === "export" && failure === "reader failure") ||
      (tool === "git" && command === "ls-tree" && failure === "listing producer failure") ||
      (tool === "git" && command === "hash-object" && failure === "hash producer failure")) {
    if (output) writeFileSync(1, output);
    process.exit(42);
  }
  if (tool === "git" && command === "ls-tree" && failure === "unterminated listing") {
    output = output.subarray(0, -1);
  } else if (tool === "git" && ((command === "hash-object" && failure === "incomplete hash output") ||
      (command === "ls-tree" && failure === "omitted required inventory component"))) {
    const separator = output.includes(0) ? "\0" : "\n";
    const records = output.toString("utf8").split(separator).slice(0, -1);
    const retained = failure === "incomplete hash output" ? records.slice(0, -1)
      : records.filter(record => record.slice(record.indexOf("\t") + 1) !== "package.json");
    output = Buffer.from(retained.join(separator) + separator);
  } else if (tool === "export") {
    const relative = phase === "bootstrap" ? "scripts/pr-lib/cache-lifetime.mjs"
      : failure === "parent symlink" ? "scripts/lib"
      : failure === "leaf symlink" ? "scripts/lib/plain-gh.mjs"
      : "scripts/lib/anchor-review-record.mjs";
    const path = join(destination, relative);
    if (failure === "missing") rmSync(path);
    else if (failure === "tampered") appendFileSync(path, "\n// tampered\n");
    else if (failure === "leaf symlink" || failure === "parent symlink") {
      renameSync(path, env.OPENCLAW_TEST_LINK_TARGET);
      symlinkSync(env.OPENCLAW_TEST_LINK_TARGET, path);
    }
  }
}
if (output) writeFileSync(1, output);
`,
    );
    const gitFault = ["hash producer failure", "incomplete hash output"].includes(failure)
      ? "hash-object"
      : [
            "listing producer failure",
            "unterminated listing",
            "omitted required inventory component",
          ].includes(failure)
        ? "ls-tree"
        : undefined;
    if (gitFault) {
      writeExecutable(
        join(fixture.bin, "git"),
        `#!/bin/sh
# Let the helper parse prefixes and decide the phase only for possible fault calls.
for arg do
  if [ "$arg" = "${gitFault}" ]; then exec "$OPENCLAW_TEST_NODE" "$OPENCLAW_TEST_FAULT_HELPER" git "$@"; fi
done
PATH="$OPENCLAW_TEST_BACKEND_PATH" exec "$OPENCLAW_TEST_GIT" "$@"
`,
      );
    }
    writeExecutable(
      join(fixture.bin, "bash"),
      `#!/bin/sh\ncase "\${2-}" in */export-tree.sh) exec "$OPENCLAW_TEST_NODE" "$OPENCLAW_TEST_FAULT_HELPER" export "$@" ;; esac\nexec '${resolveCommand("bash")}' "$@"\n`,
    );
    return {
      readerLog,
      archives,
      env: {
        ...fixture.env,
        OPENCLAW_TEST_GIT: resolveCommand("git"),
        OPENCLAW_TEST_BASH: resolveCommand("bash"),
        OPENCLAW_TEST_NODE: requireNodeTool("node"),
        OPENCLAW_TEST_BACKEND_PATH: process.env.PATH,
        OPENCLAW_TEST_FAULT_HELPER: helper,
        OPENCLAW_TEST_FAILURE: failure,
        OPENCLAW_TEST_ARCHIVE_PHASE: phase,
        OPENCLAW_TEST_ARCHIVES: archives,
        OPENCLAW_TEST_READER_LOG: readerLog,
        OPENCLAW_TEST_SELECTED_EXTRACTED: join(fixture.root, "selected-extracted"),
        OPENCLAW_TEST_LINK_TARGET: join(fixture.root, "anchor-matching-link-target"),
      },
    };
  }

  it("materializes the origin/main anchor wrapper when canonical is parked elsewhere", () => {
    const names = [
      "space name",
      ...(process.platform === "win32"
        ? []
        : ["tab\tname", 'quote"name', "backslash\\name", "control\u0001name", "newline\nname"]),
    ];
    const directory = "scripts/pr-lib/path-spelling";
    const fixture = makeMismatchedWrapperRepo({
      toolingOnly: true,
      dispatchBody: `node -e '
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { strictEqual } = require("node:assert");
for (const name of ${JSON.stringify(names)}) {
  strictEqual(readFileSync(join(process.argv[1], "pr-lib/path-spelling", name), "utf8"), "anchored path bytes\\n");
}
console.log("anchored paths verified");
' "$script_parent_dir" || return;
echo "canonical wrapper executed";`,
    });
    mkdirSync(join(fixture.canonical, directory));
    for (const name of names) {
      writeFileSync(join(fixture.canonical, directory, name), "anchored path bytes\n");
    }
    fixture.commit(["--", directory], true);
    parkCanonicalOffAnchor(fixture);
    const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...fixture.env, OPENCLAW_PR_PHASE_TIMINGS: "1", LC_ALL: "C" },
    });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).not.toContain("openclaw-pr-timing");
    const phases = Array.from(
      result.stderr.matchAll(/^openclaw-pr-timing phase=(\S+) seconds=\d+\.\d{3}$/gm),
      ([, phase]) => phase,
    ).filter((phase): phase is string => phase !== undefined);
    expect(phases).toContain("wrapper-bootstrap");
    expect(phases).toContain("dependency-reentry");
    expect(phases).toContain("dependency-collection");
    expect(
      [...new Set(phases)].filter(
        (phase) =>
          !["wrapper-bootstrap", "dependency-reentry", "dependency-collection"].includes(phase),
      ),
    ).toEqual([
      "workflow-selection",
      "wrapper-selection",
      "dependency-lifetime",
      "wrapper-inventory",
      "wrapper-export",
      "wrapper-verify",
      "dependency-handoff",
      "operation-lock",
      "workflow-qualification",
    ]);
    expect(result.stdout).toContain("canonical wrapper executed");
    expect(result.stdout).toContain("anchored paths verified");
    expect(result.stdout).not.toContain("local wrapper executed");
    expect(result.stdout).not.toContain("parked canonical executed");
    expect(result.stderr).toContain(
      "running wrapper code materialized from the refs/remotes/origin/main trust anchor",
    );
    expect(result.stderr).not.toContain("Refusing to silently substitute");
    collectFinishedDependencies(fixture);
    const anchors = matchingEntries(fixture.root, "openclaw-pr-anchor-v3.");
    expect(anchors).toHaveLength(0);
  });

  itPosix.for([
    { outcome: "failure", args: ["ci-dispatch", "123"], exitCode: 17, interrupt: false },
    { outcome: "SIGTERM", args: ["ci-dispatch", "123"], exitCode: 143, interrupt: true },
    { outcome: "unsupervised usage", args: ["unknown-command"], exitCode: 2, interrupt: false },
  ])(
    "retires the materialized anchor after $outcome",
    async ({ args, exitCode, interrupt }, { signal }) => {
      const fixture = makeMismatchedWrapperRepo({
        toolingOnly: true,
        dispatchBody: `mark_pr_operation_side_effects_started || return;
node -e '
const { renameSync, writeFileSync } = require("node:fs");
if (process.env.PR_TEST_INTERRUPT === "1") process.stdin.resume();
writeFileSync(process.env.PR_TEST_STARTED + ".pending", "operation started\\n");
renameSync(process.env.PR_TEST_STARTED + ".pending", process.env.PR_TEST_STARTED);
console.log("operation started");
if (process.env.PR_TEST_INTERRUPT !== "1") process.exit(Number(process.env.PR_TEST_EXIT));
';`,
      });
      parkCanonicalOffAnchor(fixture);
      const started = join(fixture.root, "operation-started");
      const env = {
        ...fixture.env,
        PR_TEST_STARTED: started,
        PR_TEST_EXIT: String(exitCode),
        PR_TEST_INTERRUPT: interrupt ? "1" : "0",
      };
      let result;
      if (interrupt) {
        const ready = createDeferred();
        const child = spawn(join(fixture.linked, "scripts/pr"), args, {
          cwd: fixture.linked,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const completed = once(child, "close");
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (data) => {
          stdout += data;
          if (existsSync(started)) {
            ready.resolve();
          }
        });
        child.stderr.setEncoding("utf8").on("data", (data) => {
          stderr += data;
        });
        try {
          await withinTest(
            awaitGateBeforeSettlement(ready.promise, completed, "operation did not start"),
            signal,
          );
          expect(readScript(started)).toBe("operation started\n");
          expect(child.kill("SIGTERM")).toBe(true);
          const [status, childSignal] = await withinTest(completed, signal);
          expect(childSignal).toBeNull();
          result = { status, stdout, stderr };
        } finally {
          child.stdin.end();
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            await completed;
          }
        }
      } else {
        result = runWrapper(fixture, args, "linked", { env });
      }
      expect(result.status, result.stdout + result.stderr).toBe(exitCode);
      expect(result.stderr).toContain("running wrapper code materialized from");
      expect(result.stderr).not.toContain("openclaw-pr-timing");
      if (args[0] === "ci-dispatch") {
        expect(readScript(started)).toBe("operation started\n");
      }
      collectFinishedDependencies(fixture);
      expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
    },
  );

  itPosix("retires the materialized anchor when its wrapper exec fails", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    parkCanonicalOffAnchor(fixture);
    writeExecutable(
      join(fixture.bin, "bash"),
      `#!/bin/sh
'${resolveCommand("bash")}' "$@" || exit
case "\${2##*/}:\${6##*/}" in export-tree.sh:${ANCHOR_PREFIX}*) chmod a-x "$6/scripts/pr" ;; esac
`,
    );
    const result = runWrapper(fixture, ["unknown-command"], "linked", {
      env: fixture.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    collectFinishedDependencies(fixture);
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
    expect(result.stderr).toContain("Unable to execute the materialized scripts/pr wrapper.");
  });

  itPosix("rejects altered exporter bytes before executing them", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    parkCanonicalOffAnchor(fixture);
    const executed = join(fixture.root, "unverified-exporter-executed");
    writeExecutable(
      join(fixture.bin, "git"),
      `#!/bin/sh
case "$*" in *"show "*":scripts/pr-lib/export-tree.sh") echo '# alternate fixture version'; exit 0 ;; esac
exec '${resolveCommand("git")}' "$@"
`,
    );
    writeExecutable(
      join(fixture.bin, "bash"),
      `#!/bin/sh
case "$2" in */export-tree.sh) : > '${executed}'; exit 1 ;; esac
exec '${resolveCommand("bash")}' "$@"
`,
    );
    const result = runWrapper(fixture, ["unknown-command"]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("Bootstrap helper qualification failed");
    expect(existsSync(executed)).toBe(false);
  });

  itPosix("materializes only selected blobs in a partial clone without the Python exporter", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    writeExecutable(
      join(fixture.bin, "python3"),
      `#!/bin/sh\ncase "$3" in */export-tree.py) exit 99 ;; esac\nexec '${resolveCommand("python3")}' "$@"\n`,
    );
    fixture.write("unrelated.bin", "unrelated promised content\n");
    fixture.commit(["unrelated.bin"], true);
    const missing = fixture.gitText(["rev-parse", "HEAD:unrelated.bin"]);
    const object = join(fixture.canonical, ".git/objects", missing.slice(0, 2), missing.slice(2));
    parkCanonicalOffAnchor(fixture);
    fixture.git(fixture.canonical, ["config", "remote.origin.promisor", "true"]);
    fixture.git(fixture.canonical, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    rmSync(object);
    const trace = join(fixture.root, "export.trace");
    const result = runWrapper(fixture, ["unknown-command"], "linked", {
      env: { ...fixture.env, GIT_TRACE2_PERF: trace },
    });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(readScript(trace)).not.toContain("fetch_count:");
  });

  itPosix.each([
    "producer failure",
    "reader failure",
    "listing producer failure",
    "hash producer failure",
    "incomplete hash output",
    "unterminated listing",
    "omitted required inventory component",
    "leaf symlink",
    "parent symlink",
    "tampered",
    "missing",
  ])("refuses anchor extraction on %s", (failure) => {
    const sourceFault = failure === "tampered" || failure === "missing";
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true, realModules: sourceFault });
    if (sourceFault) {
      advanceAnchorReviewDependency(fixture);
    }
    parkCanonicalOffAnchor(fixture);
    const fault = exportFaultFixture(fixture, failure, "selected");
    const result = runWrapper(fixture, ["unknown-command"], "linked", { env: fault.env });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("Refusing to silently substitute");
    expect(result.stderr).not.toContain("running wrapper code materialized from");
    if (!sourceFault) {
      expect(
        result.stderr
          .split("\n")
          .find((line) => line.startsWith("differing wrapper components vs origin/main:")),
      ).toBe("differing wrapper components vs origin/main: scripts/pr-lib");
      expect(existsSync(fault.readerLog)).toBe(failure !== "producer failure");
    }
    collectFinishedDependencies(fixture);
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
  });

  itPosix.each([
    "producer failure",
    "reader failure",
    "hash producer failure",
    "tampered",
    "leaf symlink",
  ])("retains the owned anchor without executing helpers after bootstrap %s", (failure) => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    parkCanonicalOffAnchor(fixture);
    const callerExecuted = join(fixture.root, "caller-helper-executed");
    writeFileSync(
      join(fixture.linked, "scripts/pr-lib/materialized-anchor.mjs"),
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(callerExecuted)}, "untrusted caller helper executed");
throw new Error("untrusted caller helper executed");
`,
    );
    fixture.commit(["scripts/pr-lib/materialized-anchor.mjs"], false, fixture.linked);
    const fault = exportFaultFixture(fixture, failure, "bootstrap");
    const result = runWrapper(fixture, ["unknown-command"], "linked", { env: fault.env });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(
      failure === "producer failure" || failure === "reader failure"
        ? "Bootstrap closure unavailable; retaining"
        : "Bootstrap helper qualification failed; retaining",
    );
    expect(result.stderr).toContain(
      "Warning: retaining PR anchor before bootstrap helper qualification:",
    );
    expect(result.stderr).not.toContain("running wrapper code materialized from");
    expect(existsSync(callerExecuted)).toBe(false);
    expect(existsSync(fault.readerLog)).toBe(false);
    const archives = existsSync(fault.archives) ? jsonLines(fault.archives) : [];
    expect(archives).toEqual(
      failure === "hash producer failure"
        ? []
        : [
            {
              phase: "bootstrap",
              components: [
                "scripts/pr",
                "scripts/pr-lib/wrapper-components.txt",
                "scripts/pr-lib/cache-lifetime.mjs",
                "scripts/pr-lib/materialized-anchor.mjs",
                "scripts/pr-lib/cache-lifetime-process.py",
                "scripts/pr-lib/dependency-lifetime-inherit.cjs",
                "scripts/pr-lib/git-invocation.mjs",
                "scripts/pr-lib/materialize-dependencies.mjs",
                "scripts/pr-lib/dependency-inputs.json",
                "scripts/windows-cmd-helpers.mjs",
                "scripts/pr-lib/export-tree.py",
              ],
            },
          ],
    );
    const anchors = matchingEntries(fixture.root, "openclaw-pr-anchor-v3.");
    expect(anchors).toHaveLength(1);
    const anchor = join(fixture.root, anchors[0]!);
    expect(lstatSync(anchor).isDirectory()).toBe(true);
    expect(statSync(anchor).uid).toBe(statSync(fixture.root).uid);
    expect(statSync(anchor).mode & 0o777).toBe(0o700);
    expect(existsSync(join(anchor, ".pr-bootstrap/scripts/pr-lib/cache-lifetime.mjs"))).toBe(
      failure !== "producer failure" && failure !== "hash producer failure",
    );
  });

  itPosix("executes extracted helpers through a symlinked temporary root", () => {
    const fixture = makeMismatchedWrapperRepo({ realModules: true, toolingOnly: true });
    fixture.write(
      "scripts/pr-lib/gates.sh",
      `ci_dispatch() { node "$(review_artifacts_helper_path)" template "$1" "${REVIEWED_HEAD}"; }\n`,
    );
    fixture.commit(["scripts/pr-lib/gates.sh"], true);
    parkCanonicalOffAnchor(fixture);
    const temporaryAlias = join(fixture.root, "temporary-alias");
    symlinkSync(fixture.root, temporaryAlias, "dir");
    const result = runWrapper(fixture, ["ci-dispatch", String(REVIEWED_PR)], "linked", {
      env: { ...fixture.env, TMPDIR: temporaryAlias },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stdout, "the extracted helper must not silently skip its entrypoint").toContain(
      REVIEWED_HEAD,
    );
    expect(JSON.parse(result.stdout).pr).toEqual({ number: REVIEWED_PR, headSha: REVIEWED_HEAD });
  });

  itPosix(
    "executes review artifacts from the extracted anchor dependency closure with canonical dirty added dependency",
    () => {
      const fixture = makeMismatchedWrapperRepo({ realModules: true, toolingOnly: true });
      advanceAnchorReviewDependency(fixture);
      fixture.write(
        "scripts/lib/anchor-review-record.mjs",
        "throw new Error('unreviewed dependency');\n",
      );
      const { anchor } = materializeAnchor(fixture);
      fixture.write("gh", "#!/bin/sh\necho forbidden-gh >&2\nexit 99\n", fixture.bin);
      writeReviewArtifacts(fixture.linked, validReview());
      const result = runCommand(
        "bash",
        [
          "-c",
          [
            "set -euo pipefail",
            'script_parent_dir="$1/scripts"',
            'source "$script_parent_dir/pr-lib/review.sh"',
            'node "$(review_artifacts_helper_path)" template "$2" "$3"',
            'node "$(review_artifacts_helper_path)" validate .local/review.json .local/pr-meta.json',
          ].join("\n"),
          "anchor-review",
          anchor,
          String(REVIEWED_PR),
          REVIEWED_HEAD,
        ],
        fixture.env,
        fixture.linked,
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(JSON.parse(result.stdout).pr).toEqual({
        number: REVIEWED_PR,
        headSha: REVIEWED_HEAD,
      });
    },
  );

  itPosix(
    "keeps extracted dependency pins and executes the planner's source-scanning child",
    () => {
      const fixture = makeMismatchedWrapperRepo({ realModules: true });
      parkCanonicalOffAnchor(fixture);
      const { anchor } = materializeAnchor(fixture);
      fixture.write("gh", "#!/bin/sh\necho forbidden-gh >&2\nexit 99\n", fixture.bin);
      const nodeExecPath = requireNodeTool("node");
      const run = (args: string[]) => runCommand(nodeExecPath, args, fixture.env, anchor);
      const canonicalYaml = join(fixture.canonical, "node_modules/yaml");
      rmSync(canonicalYaml);
      const replacementYaml = join(fixture.root, "replacement-yaml");
      mkdirSync(replacementYaml);
      writeFileSync(join(replacementYaml, "package.json"), '{"main":"index.js"}');
      writeFileSync(
        join(replacementYaml, "index.js"),
        'throw new Error("replacement yaml executed");\n',
      );
      for (const state of ["removed", "redirected"]) {
        if (state === "redirected") {
          symlinkSync(replacementYaml, canonicalYaml, "dir");
        }
        const verified = run(["scripts/verify-pr-hosted-gates.mjs"]);
        expect.soft(verified.status, `${state}\n${verified.stderr}`).toBe(1);
        expect
          .soft(verified.stderr, state)
          .toContain("Usage: node scripts/verify-pr-hosted-gates.mjs");
      }

      mkdirSync(join(fixture.linked, "src"), { recursive: true });
      mkdirSync(join(fixture.linked, "test/probe"), { recursive: true });
      fixture.write("src/anchor-value.ts", "export const value = 1;\n", fixture.linked);
      fixture.write(
        "test/probe/anchor.test.ts",
        'import { value } from "../../src/anchor-value.js";\nvoid value;\n',
        fixture.linked,
      );
      fixture.commit(["src", "test/probe"], false, fixture.linked);
      const base = fixture.gitText(["rev-parse", "HEAD"], fixture.linked);
      fixture.write("src/anchor-value.ts", "export const value = 2;\n", fixture.linked);
      fixture.commit(["src/anchor-value.ts"], false, fixture.linked);
      const head = fixture.gitText(["rev-parse", "HEAD"], fixture.linked);
      const planned = runCommand(
        nodeExecPath,
        [join(anchor, "scripts/pr-lib/crabbox-gate-plan.mts"), "--base", base, "--head", head],
        fixture.env,
        fixture.linked,
      );
      expect(planned.status, planned.stderr).toBe(0);
      expect(JSON.parse(planned.stdout)).toMatchObject({
        baseSha: base,
        headSha: head,
        changedPaths: [{ path: "src/anchor-value.ts", status: "M" }],
        targets: ["test/probe/anchor.test.ts"],
      });
    },
  );

  it("loads hosted-gate verification from the anchor without caller-owned aliases", () => {
    const fixture = makeMismatchedWrapperRepo({
      dispatchBody: 'node "$script_parent_dir/verify-pr-hosted-gates.mjs" --anchor-proof;',
    });
    fixture.write(
      "caller-dependency.mts",
      'export const minimatch = null;\nthrow new Error("caller workspace dependency executed");\n',
      fixture.linked,
    );
    fixture.write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: {
            minimatch: ["./caller-dependency.mts"],
            "@openclaw/normalization-core/record-coerce": [
              "./packages/normalization-core/src/record-coerce.ts",
            ],
          },
        },
      }),
      fixture.linked,
    );
    fixture.commit(["caller-dependency.mts", "tsconfig.json"], false, fixture.linked);
    const recordPath = "packages/normalization-core/src/record-coerce.ts";
    fixture.write(
      recordPath,
      `throw new Error("caller workspace normalization executed");\n${readScript(recordPath)}`,
      fixture.linked,
    );
    fixture.commit([recordPath], false, fixture.linked);
    parkCanonicalOffAnchor(fixture);
    const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...fixture.env, TMPDIR: fixture.root },
    });
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stdout + result.stderr).toContain("Unknown option: --anchor-proof");
    expect(result.stdout + result.stderr).not.toContain("Cannot find module");
  });

  itPosix(
    "loads matching linked helper dependencies without an install or dev-wrapper opt-in",
    () => {
      const dependencies = ["tsx", "zod", "minimatch", "yaml"];
      const fixture = makeMismatchedWrapperRepo({
        dispatchBody: `node -e '
const { realpathSync } = require("node:fs");
const { join } = require("node:path");
console.log("anchor-dependencies=" + JSON.stringify(${JSON.stringify(dependencies)}.map((name) => realpathSync(join(process.argv[1], "..", "node_modules", name)))));
' "$script_parent_dir" || return;
node "$script_parent_dir/verify-pr-hosted-gates.mjs" --anchor-proof;`,
      });
      fixture.git(fixture.linked, ["reset", "--hard", "refs/remotes/origin/main"]);
      parkCanonicalOffAnchor(fixture);
      const linkedModules = join(fixture.linked, "node_modules");
      expect(existsSync(linkedModules)).toBe(false);
      const targets = dependencies.map((name) =>
        realpathSync(join(fixture.canonical, "node_modules", name)),
      );
      const ghCalled = join(fixture.root, "gh-called");
      fixture.write("gh", `#!/bin/sh\ntouch "${ghCalled}"\nexit 99\n`, fixture.bin);
      const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked");
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain("Unknown option: --anchor-proof");
      expect(existsSync(ghCalled)).toBe(false);
      expect(existsSync(linkedModules)).toBe(false);
      expect(result.stderr).not.toContain("dev-wrapper opt-in");
      collectFinishedDependencies(fixture);
      const anchors = matchingEntries(fixture.root, "openclaw-pr-anchor-v3.");
      expect(anchors).toHaveLength(0);
      const dependencyProof = result.stdout
        .split("\n")
        .find((line) => line.startsWith("anchor-dependencies="));
      expect(dependencyProof).toBeDefined();
      expect(JSON.parse(dependencyProof!.slice("anchor-dependencies=".length))).toEqual(targets);
      expect(targets.every((target) => existsSync(target))).toBe(true);
      expect(result.stderr).toContain("matches origin/main but has no node_modules directory");
      expect(result.stderr).toContain("running wrapper code materialized from");
    },
  );

  it.each(["handoff", "inventory"])(
    "keeps the refusal when the anchor lacks its %s",
    (contract) => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      fixture.git(fixture.canonical, ["checkout", "main"]);
      if (contract === "handoff") {
        const legacy = readScript(join(fixture.canonical, "scripts/pr")).replaceAll(
          "OPENCLAW_PR_ANCHOR_REPO_ROOT",
          "OPENCLAW_PR_LEGACY_UNSUPPORTED",
        );
        fixture.write("scripts/pr", legacy);
      } else {
        rmSync(join(fixture.canonical, "scripts/pr-lib/wrapper-components.txt"));
      }
      fixture.commit(["-u", "scripts/pr", "scripts/pr-lib"], true);
      fixture.git(fixture.linked, ["fetch", "origin", "main"]);
      parkCanonicalOffAnchor(fixture);
      const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Refusing to silently substitute");
      expect(result.stdout).not.toContain("canonical wrapper executed");
      expect(result.stdout).not.toContain("local wrapper executed");
    },
  );

  describe("alias wrapper trust delegation", () => {
    function makeAliasFixture() {
      const fixture = makeMismatchedWrapperRepo({ realModules: true, toolingOnly: true });
      fixture.git(fixture.linked, ["checkout", "--detach", "refs/remotes/origin/main"]);
      linkPrWrapperDependencies(fixture.linked);
      for (const alias of ["pr-prepare", "pr-review", "pr-merge"]) {
        cpSync(join("scripts", alias), join(fixture.linked, "scripts", alias));
      }
      fixture.git(fixture.canonical, ["checkout", "-b", "parked"]);
      fixture.write("scripts/pr", '#!/bin/sh\necho "stale canonical wrapper executed"\nexit 91\n');
      fixture.commit(["scripts/pr"]);
      const recorder = join(fixture.bin, "node");
      writeFileSync(
        recorder,
        '#!/bin/sh\nif [ "$1" = "$PR_TEST_SUPERVISOR" ]; then\n  printf \'%s\\0\' "$PWD" "$@"\n  exit 73\nfi\nexec "$PR_TEST_REAL_NODE" "$@"\n',
      );
      chmodSync(recorder, 0o755);
      const caller = join(fixture.root, "caller directory");
      mkdirSync(caller);
      return {
        ...fixture,
        caller,
        env: {
          ...fixture.env,
          PR_TEST_REAL_NODE: requireNodeTool("node"),
          PR_TEST_SUPERVISOR: join(fixture.linked, "scripts/pr-lib/process-group-runner.mjs"),
        },
      };
    }

    itPosix.each([
      ["pr-prepare", ["run", "123"], ["prepare-run", "123"]],
      [
        "pr-review",
        ["123", "argument with spaces", ""],
        ["review-init", "123", "argument with spaces", ""],
      ],
      ["pr-merge", ["run", "123"], ["merge-run", "123"]],
    ] as const)("%s delegates %j through the trusted sibling", (alias, args, mapped) => {
      const fixture = makeAliasFixture();
      const result = runCommand(
        join(fixture.linked, "scripts", alias),
        args,
        fixture.env,
        fixture.caller,
      );
      expect(result.status, result.stderr).toBe(73);
      expect(result.stderr).toBe("");
      expect(result.stdout.split("\0")).toEqual([
        fixture.caller,
        join(fixture.linked, "scripts/pr-lib/process-group-runner.mjs"),
        fixture.canonical,
        join(fixture.linked, "scripts/pr"),
        ...mapped,
        "",
      ]);
    });

    itPosix.each([
      ["pr-prepare", ["run", "123"]],
      ["pr-review", ["123"]],
      ["pr-merge", ["run", "123"]],
    ] as const)(
      "%s preserves refusal with a spoofed anchor and developer opt-in",
      (alias, args) => {
        const fixture = makeAliasFixture();
        fixture.git(fixture.linked, ["branch", "origin/main", "refs/remotes/origin/main"]);
        fixture.git(fixture.linked, ["update-ref", "-d", "refs/remotes/origin/main"]);
        const result = runCommand(
          join(fixture.linked, "scripts", alias),
          args,
          { ...fixture.env, OPENCLAW_PR_DEV_WRAPPER: "1" },
          fixture.caller,
        );
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("Refusing to silently substitute");
        expect(result.stderr).toContain("classified landing; dev-wrapper opt-in is unavailable");
        expect(result.stdout).toBe("");
      },
    );
  });

  it("refuses to substitute a different canonical wrapper implementation", () => {
    const { repo, linked, git, run } = unanchoredWrapperFixture("openclaw-pr-wrapper-revision-");
    expect(existsSync(join(repo, "src"))).toBe(false);
    expect(git(repo, ["worktree", "add", "-b", "feature", linked]).status).toBe(0);

    const refusal = "scripts/pr wrapper files have uncommitted changes";
    for (const component of ["scripts/pr-lib/merge.sh", "scripts/lib/local-check-runtime.mts"]) {
      writeFileSync(join(linked, component), "# dirty linked\n");
      const dirtyResult = run();
      expect(dirtyResult.status, component).toBe(1);
      expect(dirtyResult.stderr, component).toContain(refusal);
      expect(git(linked, ["add", "--", component]).status).toBe(0);
      const staged = run();
      expect(staged.status, component).toBe(1);
      expect(staged.stderr, component).toContain(refusal);
      expect(git(linked, ["restore", "--staged", "--worktree", "--", component]).status).toBe(0);
    }

    writeFileSync(join(repo, "scripts", "pr-lib", "merge.sh"), "# dirty canonical\n");
    const dirtyResult = run();
    expect(dirtyResult.status).toBe(1);
    expect(dirtyResult.stderr).toContain(
      "scripts/pr implementation differs between this worktree and the canonical checkout",
    );
    expect(git(repo, ["restore", "scripts/pr-lib/merge.sh"]).status).toBe(0);

    writeFileSync(join(linked, "scripts", "lib", "local-check-runtime.mts"), "// linked\n");
    expect(git(linked, ["add", "scripts/lib/local-check-runtime.mts"]).status).toBe(0);
    expect(git(linked, ["commit", "-m", "test: linked wrapper"]).status).toBe(0);

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "scripts/pr implementation differs between this worktree and the canonical checkout",
    );
    expect(result.stderr).toContain("scripts/lib/local-check-runtime.mts");
  });

  it("runs the local wrapper when it matches origin/main and the canonical checkout is parked elsewhere", () => {
    const { repo, linked, git, run } = unanchoredWrapperFixture("openclaw-pr-wrapper-anchor-");
    expect(git(repo, ["update-ref", "refs/remotes/origin/main", "main"]).status).toBe(0);
    expect(git(repo, ["worktree", "add", "-b", "feature", linked]).status).toBe(0);

    expect(git(repo, ["switch", "-c", "release/test-train"]).status).toBe(0);
    writeFileSync(join(repo, "scripts", "pr-lib", "merge.sh"), "# release drift\n");
    expect(git(repo, ["add", "scripts/pr-lib/merge.sh"]).status).toBe(0);
    expect(git(repo, ["commit", "-m", "test: release drift"]).status).toBe(0);

    const result = run();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Refusing to silently substitute");
    expect(result.stderr).not.toContain("scripts/pr implementation differs");
    expect(result.stderr).not.toContain("differing wrapper components vs origin/main");
    expect(result.stderr).not.toContain("uncommitted changes");

    expect(git(repo, ["update-ref", "-d", "refs/remotes/origin/main"]).status).toBe(0);
    expect(git(repo, ["update-ref", "refs/heads/origin/main", "main"]).status).toBe(0);
    const spoofed = run();

    expect(spoofed.status).toBe(1);
    expect(spoofed.stderr).toContain(
      "scripts/pr implementation differs between this worktree and the canonical checkout",
    );
  });
});
