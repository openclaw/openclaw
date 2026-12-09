import { execFileSync, spawnSync } from "node:child_process";
import { constants, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repositorySeeds = useAutoCleanupTempDirTracker(afterAll);
let seed: ReturnType<typeof buildFixture> | undefined;
const script = join(process.cwd(), "scripts/release-backport-companions.mjs");

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

function commit(root: string, message: string, files: Record<string, string>): string {
  for (const [path, value] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value, "utf8");
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function audit(root: string, bounds: Record<string, string> = {}, ...flags: string[]) {
  const args = Object.entries(bounds).flatMap(([name, value]) => [`--${name}`, value]);
  return spawnSync(process.execPath, [script, ...flags, ...args, "--json"], {
    cwd: root,
    encoding: "utf8",
  });
}

function fixture() {
  // Keep every ref/object private while the suite retains the completed graph.
  seed ??= buildFixture(repositorySeeds.make("release-backport-companions-seed-"));
  const root = tempDirs.make("release-backport-companions-");
  cpSync(seed.root, root, { recursive: true, mode: constants.COPYFILE_FICLONE });
  return { ...seed, root };
}

function buildFixture(root: string) {
  git(root, ["init", "-q", "--initial-branch=main"]);
  git(root, ["config", "user.name", "Release Test"]);
  git(root, ["config", "user.email", "release-test@example.com"]);
  for (const step of [1, 2, 3, 4]) {
    commit(root, "earlier history " + step, { "README.md": "earlier history " + step + "\n" });
  }
  const baseline = commit(root, "baseline", {
    "src/metrics.ts": "baseline\n",
    "scripts/registry.mjs": "baseline\n",
  });
  const selected = commit(root, "fix: add Prometheus IPC producer (#101)", {
    "src/metrics.ts": "selected\n",
    "scripts/prometheus-ipc-producer.mjs": "selected\n",
  });
  const samePathFollowup = commit(root, "fix: register Prometheus IPC producer (#102)", {
    "scripts/registry.mjs": 'import "./prometheus-ipc-producer.mjs";\n',
    "src/metrics.ts": "registered\n",
  });
  const prMentionFollowup = commit(root, "test: cover the #101 producer contract", {
    "test/metrics.test.ts": 'import "../src/metrics.js";\n',
  });
  git(root, ["switch", "-q", "-c", "candidate", baseline]);
  const candidate = commit(root, "prepare candidate with incomplete selected file set", {
    "src/metrics.ts": "adapted\n",
    "release-note.md": "candidate-only resolution\n",
  });

  return { baseline, candidate, prMentionFollowup, root, samePathFollowup, selected };
}

describe("release-backport-companions", () => {
  it("accepts the package-manager separator and finds companion gaps", () => {
    const repo = fixture();
    const result = audit(
      repo.root,
      {
        baseline: repo.baseline,
        candidate: repo.candidate,
        "scan-end": repo.prMentionFollowup,
        selected: repo.selected,
      },
      "--",
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);

    expect(report.selection[0].laterSamePath).toContainEqual(
      expect.objectContaining({ sha: repo.samePathFollowup, paths: ["src/metrics.ts"] }),
    );
    expect(report.selection[0].laterPrMentions).toContainEqual(
      expect.objectContaining({ sha: repo.prMentionFollowup }),
    );
    expect(report.companions).toMatchObject({
      neighborTests: expect.arrayContaining([
        { path: "test/metrics.test.ts", reason: "neighbor-test", selected: false },
      ]),
      referenceCandidates: expect.arrayContaining([
        { path: "scripts/registry.mjs", reason: "selected-file-reference", selected: false },
      ]),
    });
    expect(report.comparison.missingSelectedPaths).toEqual(["scripts/prometheus-ipc-producer.mjs"]);
    const metricsDifference = report.comparison.contentDifferences.find(
      (item: { path: string }) => item.path === "src/metrics.ts",
    );
    expect(metricsDifference).toMatchObject({ path: "src/metrics.ts", selectedSha: repo.selected });
    expect(metricsDifference.candidateObject).not.toBe(metricsDifference.object);
    expect(report.comparison.extraCandidatePaths).toEqual(["release-note.md"]);
  });

  it("finds bounded SHA-only followups across paths without matching unrelated tokens", () => {
    const repo = fixture();
    git(repo.root, ["switch", "-q", "main"]);
    const selected = commit(repo.root, "fix: standalone producer", {
      "src/standalone.ts": "fix\n",
    });
    const full = commit(repo.root, `fix: follow up on ${selected}`, {
      "src/consumer.ts": "full\n",
    });
    const abbreviated = commit(
      repo.root,
      `test: follow up\n\nCovers (${selected.slice(0, 7).toUpperCase()}) and ${selected.slice(0, 12)}.`,
      { "test/consumer.test.ts": "short\n" },
    );
    const wrongPrefix = `${selected.slice(0, 7)}${selected[7] === "a" ? "b" : "a"}`;
    const scanEnd = commit(
      repo.root,
      `unrelated: ${selected.slice(0, 6)} ${wrongPrefix} ${selected}0 x${selected} ${selected}_suffix`,
      { "unrelated.txt": "unrelated\n" },
    );
    commit(repo.root, `fix: beyond pinned end ${selected}`, { "late.txt": "late\n" });
    const result = audit(repo.root, { baseline: repo.baseline, "scan-end": scanEnd, selected });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).selection[0]).toMatchObject({
      prLookupRequired: true,
      laterSamePath: [],
      laterPrMentions: [],
      laterShaMentions: [full, abbreviated]
        .toSorted()
        .map((sha) => expect.objectContaining({ sha })),
    });
  });

  it("keeps mentions advisory and reopens only the affected companion decision", () => {
    const repo = fixture();
    const file = "scripts/prometheus-ipc-producer.mjs";
    git(repo.root, ["switch", "-qc", "line", repo.baseline]);
    git(repo.root, ["cherry-pick", "-x", repo.selected]);
    git(repo.root, ["switch", "-q", "main"]);
    const reference = commit(
      repo.root,
      `refactor: simplify output\n\nThis does not revert ${repo.selected}.`,
      {
        [file]: "refactored\n",
      },
    );
    const correction = commit(repo.root, "fix: reject broken output\n\nIntroduced by #101.", {
      [file]: "corrected\n",
    });
    const guard = commit(repo.root, "guard the caller", { caller: "guarded" });
    const scan = (exit: number) => {
      const result = audit(repo.root, { candidate: "line", "scan-end": "main" }, "--check");
      expect(result.status, result.stderr).toBe(exit);
      const { followUps }: { followUps: { sha: string; disposition: string }[] } = JSON.parse(
        result.stdout,
      );
      return Object.fromEntries(followUps.map(({ sha, disposition }) => [sha, disposition]));
    };
    git(repo.root, ["switch", "-q", "line"]);
    commit(repo.root, `chore: compared with ${correction}`, { notes: "freeze" });
    expect(scan(0)).toMatchObject({ [reference]: "lead", [correction]: "lead" });
    commit(
      repo.root,
      `audit\n\nBackport-companion: ${repo.selected} ${guard} not-applicable producer disabled`,
      { notes: "decision" },
    );
    commit(repo.root, "refresh release notes", { notes: "final" });
    expect(scan(0)[guard]).toBe("not-applicable");
    commit(repo.root, "enable producer", { [file]: "selected\nenabled\n" });
    expect(scan(1)).toMatchObject({ [guard]: "unresolved", [correction]: "lead" });
    commit(
      repo.root,
      `audit\n\nBackport-companion: ${repo.selected} ${guard} missing caller still unguarded\nBackport-companion: ${repo.selected} ${correction} missing producer still broken`,
      { notes: "reassessed" },
    );
    commit(repo.root, "adapt producer repair", { [file]: "corrected\n" });
    expect(scan(1)).toMatchObject({ [guard]: "missing", [correction]: "present-equivalent" });
    commit(repo.root, "protect release caller", { caller: "guarded" });
    expect(scan(0)[guard]).toBe("present-equivalent");
  });

  it.skipIf(process.platform === "win32")(
    "blocks a recorded missing correction from a depth-one publisher",
    () => {
      const repo = fixture();
      git(repo.root, ["switch", "-q", "main"]);
      const correction = commit(repo.root, "fix: correct the #101 producer", {
        "src/metrics.ts": "corrected\n",
      });
      git(repo.root, ["switch", "-qc", "line", repo.baseline]);
      git(repo.root, ["cherry-pick", "-x", repo.selected]);
      const candidate = commit(
        repo.root,
        "audit\n\nBackport-companion: " +
          repo.selected +
          " " +
          correction +
          " missing needs review",
        { notes: "reviewed" },
      );
      const root = tempDirs.make("shallow-companion-publisher-");
      git(root, ["clone", "-q", "--depth=1", "--branch=line", pathToFileURL(repo.root).href, "."]);
      git(root, ["fetch", "-q", "--depth=1", "origin", "main:refs/remotes/origin/main"]);
      const shallow = audit(root, { candidate, "scan-end": "origin/main" }, "--check");
      expect(shallow.status).toBe(1);
      expect(shallow.stderr).toContain("git merge-base failed");
      const bin = join(root, "bin");
      mkdirSync(bin);
      const comparison = JSON.stringify({
        ahead_by: 4,
        behind_by: 2,
        merge_base_commit: { sha: repo.baseline },
      });
      writeFileSync(join(bin, "gh"), "#!/bin/sh\nprintf '%s\\n' '" + comparison + "'\n", {
        mode: 0o755,
      });
      const result = spawnSync(
        process.execPath,
        [
          script,
          "--candidate",
          candidate,
          "--scan-end",
          "origin/main",
          "--fetch-history",
          "--check",
          "--json",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: bin + ":" + process.env.PATH,
            GITHUB_REPOSITORY: "example/project",
          },
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout, result.stderr).not.toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        blocked: true,
        pickCount: 1,
        followUps: expect.arrayContaining([
          expect.objectContaining({ sha: correction, disposition: "missing" }),
        ]),
      });
      expect(git(root, ["rev-parse", "--is-shallow-repository"])).toBe("true");
    },
  );

  it("rejects a selected commit already included in the pinned baseline", () => {
    const repo = fixture();
    const result = audit(repo.root, {
      baseline: repo.selected,
      "scan-end": repo.prMentionFollowup,
      selected: repo.selected,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("already reachable from the pinned baseline");
  });

  it("requires pinned audit bounds and a selected commit", () => {
    const root = tempDirs.make("release-backport-companions-args-");
    const result = audit(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage: release-backport-companions");
  });
});
