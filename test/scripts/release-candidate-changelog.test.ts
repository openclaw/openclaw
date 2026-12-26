import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFinalReleaseNotes } from "../../scripts/check-release-notes-range.mts";
import {
  inspectCandidateChangelogRange,
  validateCandidateChangelog,
} from "../../scripts/lib/release-candidate-changelog.mts";
import { validateStableCarry } from "../../scripts/lib/release-stable-carry.mts";
import { loadPublicationReleaseNotes } from "../../scripts/render-github-release-notes.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureGit } from "./release-publish.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const checker = resolve("scripts/check-changelog-attributions.mts");
const version = "2026.8.1";
const clean = "- Fixes: keep replies threaded. Thanks @steipete.";
const bad = "- Fixes: keep replies threaded. Thanks @codex.";

function createFixture(selectedVersion = version, split = true) {
  const root = tempDirs.make("openclaw-selected-changelog-");
  const git = fixtureGit(root, "Release Fixture", "release-fixture@example.com", true);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git("init", "-q", "--initial-branch=main");
  git("commit", "--allow-empty", "-qm", "seed history");
  const seed = git("rev-parse", "HEAD");
  const record = (text: string, auditedTarget: string) =>
    `## ${selectedVersion}\n\n### Complete contribution record\n\n` +
    `This audited record covers the complete ${seed}..${auditedTarget} history: 1 merged PR.\n\n#### Pull requests\n\n- **PR #123** ${text}\n`;
  const historical = "## 2026.7.1\n\n" + bad + "\n";
  const writeSelected = (notes = clean, credit = clean, mirror = false, auditedTarget = seed) => {
    const frozen = record(credit, auditedTarget);
    const marker = mirror ? "<!-- openclaw-docs-mirror-v1 -->\n\n" : "";
    const contribution = mirror ? "" : frozen.slice(frozen.indexOf("### Complete"));
    const section = `## ${selectedVersion}\n\n${marker}${notes}\n\n${contribution}`;
    if (split) {
      write("CHANGELOG.md", "# Changelog\n\n<!-- openclaw:split-changelog -->\n");
      write("CHANGELOG/2026.7.1.md", historical);
      write("CHANGELOG/" + selectedVersion + ".md", section);
      write("CHANGELOG/records/" + selectedVersion + ".md", frozen);
    } else {
      write("CHANGELOG.md", "# Changelog\n\n" + section + "\n" + historical);
    }
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "freeze notes");
    return git("rev-parse", "HEAD");
  };
  writeSelected();
  const targetSha = commit();
  const validate = (tag = "v" + selectedVersion, target = targetSha, rootDir = root) => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(rootDir);
    try {
      const input = { rootDir, repository: "openclaw/openclaw", tag, targetSha: target };
      return validateCandidateChangelog(input);
    } finally {
      cwd.mockRestore();
    }
  };
  return { root, git, write, writeSelected, commit, targetSha, validate };
}

describe("candidate publication changelog scope", () => {
  it("describes the exact history after the recorded target without blocking release preparation", () => {
    const f = createFixture();
    const snapshot = (recordedTarget: string, targetSha: string) =>
      inspectCandidateChangelogRange({
        rootDir: f.root,
        repository: "example/project",
        recordedTarget,
        targetSha,
        changelogPaths: f.validate(undefined, targetSha).changelogPaths,
      });
    expect(snapshot(f.targetSha, f.targetSha)).toMatchObject({
      commitCount: 0,
      summary: "Contribution record covers the candidate.",
    });
    f.writeSelected(clean + " More detail.");
    const notes = f.commit();
    expect(snapshot(f.targetSha, notes)).toMatchObject({
      commitCount: 1,
      latestChangeOutsideChangelog: null,
      summary: "1 commit after the audited record (selected changelog paths only).",
    });
    f.write("package.json", '{"version":"2026.8.1"}');
    f.write("docs/reference/database-schemas/state-schema-history.md", "2026.8.1");
    const prepared = f.commit();
    expect(snapshot(f.targetSha, prepared)).toMatchObject({
      candidate: prepared,
      commitCount: 2,
      latestChangeOutsideChangelog: prepared,
      compareUrl: `https://github.com/example/project/compare/${f.targetSha}...${prepared}`,
    });
    f.write("src/product.ts", "export const enabled = true;");
    f.commit();
    f.git("revert", "--no-edit", "HEAD");
    const reverted = f.git("rev-parse", "HEAD");
    expect(snapshot(prepared, reverted)).toMatchObject({
      commitCount: 2,
      latestChangeOutsideChangelog: reverted,
      summary: expect.stringContaining(
        `Review changes outside the selected changelog: https://github.com/example/project/compare/${prepared}...${reverted}`,
      ),
    });
  });

  it("qualifies a mixed notes and product change, but publishes only audited code or a version stamp", () => {
    const f = createFixture();
    const publish = (targetSha: string) =>
      checkFinalReleaseNotes({
        rootDir: f.root,
        repository: "example/project",
        tag: "v" + version,
        targetSha,
      });
    f.write("package.json", JSON.stringify({ version: "2026.7.1" }));
    const code = f.commit();
    f.writeSelected(clean, clean, false, code);
    f.write("package.json", JSON.stringify({ version }));
    publish(f.commit());
    f.writeSelected(clean + " More detail.", clean, false, code);
    f.write("package.json", JSON.stringify({ version, main: "other.js" }));
    const mixed = f.commit();
    expect(f.validate(undefined, mixed).releaseNotesCheck.status).toBe("passed");
    expect(() => publish(mixed)).toThrow("non-version changes: package.json");
    f.writeSelected(clean, clean, false, mixed);
    publish(f.commit());
  });

  it("publishes from a shallow checkout when the audited ancestor is beyond the first fetch", () => {
    const f = createFixture();
    const audited = f.targetSha;
    for (let i = 0; i < 97; i++) {
      f.git("commit", "--allow-empty", "-qm", "release history " + i);
    }
    f.writeSelected(clean, clean, false, audited);
    const target = f.commit();
    const shallow = tempDirs.make("openclaw-publisher-notes-");
    const git = fixtureGit(shallow, "Release Fixture", "release-fixture@example.com", true);
    f.git("config", "uploadpack.allowFilter", "true");
    git("init", "-q", "--initial-branch=main");
    git("remote", "add", "origin", pathToFileURL(f.root).href);
    git("fetch", "--no-tags", "--depth=1", "origin", target);
    git("fetch", "--no-tags", "--depth=1", "origin", audited);
    git("update-ref", "--no-deref", "HEAD", target);
    const args = [
      resolve("scripts/check-release-notes-range.mts"),
      "v" + version,
      target,
      "example/project",
      f.root,
    ];
    const run = (...options: string[]) =>
      spawnSync(process.execPath, [...args, ...options], { cwd: shallow, encoding: "utf8" });
    expect(run().status).toBe(1);
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    const result = run("--deepen-from-origin");
    expect(result.status, result.stderr).toBe(0);
    expect(git("rev-list", "--count", audited + "..HEAD")).toBe("98");
  });

  it("rejects an available audited commit outside the release history in publication fetch mode", () => {
    const f = createFixture();
    const unrelated = f.git("commit-tree", "HEAD^{tree}", "-m", "different history");
    f.writeSelected(clean, clean, false, unrelated);
    expect(() =>
      checkFinalReleaseNotes({
        rootDir: f.root,
        repository: "example/project",
        tag: "v" + version,
        targetSha: f.commit(),
        deepenFromOrigin: true,
      }),
    ).toThrow("The release notes need an audited record on the final release's history.");
  });

  it("publishes test and prose changes without dismissing changes to the same shipped code", () => {
    const f = createFixture();
    const path = "src/reply.ts";
    const writeReply = (reply: string) =>
      f.write(path, reply + "\nexport const text = `hello\n// inside the reply`;\n");
    f.write("package.json", '{"files":[]}');
    writeReply("// A greeting.");
    f.write("src/help.mjs", "// Help.\nexport const help = true;\n");
    const audited = f.commit();
    const freeze = (decisions = "") => f.writeSelected(clean, clean + decisions, false, audited);
    const publish = (targetSha: string) =>
      checkFinalReleaseNotes({
        rootDir: f.root,
        repository: "example/project",
        tag: "v" + version,
        targetSha,
      });
    freeze();
    writeReply("// The initial greeting.");
    f.write("src/help.mjs", "// More detail.\nexport const help = true;\n");
    f.write("test-fixtures/reply.json", "{}");
    f.write("src/reply.test.ts", "// New examples");
    publish(f.commit());
    f.write(path, "export const text = `hello\n// new reply`;\n");
    f.write("src/reply.test.ts", "// More examples");
    const changed = f.commit();
    expect(() => publish(changed)).toThrow("- " + changed + " freeze notes");
    freeze(
      "\nNot noted for v" + version + " " + changed + ": already described in the greeting note.",
    );
    publish(f.commit());
    f.write(path, "// @ts-nocheck\nexport const text = `hello\n// new reply`;\n");
    const directive = f.commit();
    const report = spawnSync(
      process.execPath,
      [
        resolve("scripts/check-release-notes-range.mts"),
        "v" + version,
        directive,
        "example/project",
      ],
      { cwd: f.root, encoding: "utf8" },
    ).stderr;
    expect(report).toContain("- " + directive + " freeze notes");
    const line = report.match(/^Not noted for .* set-[a-f0-9]{64}: <reason>$/mu)?.[0];
    expect(line).toBeDefined();
    freeze("\n" + line!.replace("<reason>", "covered by the existing greeting note."));
    publish(f.commit());
    f.write(path, "export const text = 'another greeting';");
    const later = f.commit();
    expect(() => publish(later)).toThrow("- " + later + " freeze notes");
  });

  it("does not let pinned tooling notes repair a new frozen candidate", () => {
    const f = createFixture();
    f.write("package.json", '{"files":[]}');
    f.writeSelected(clean, clean, false, f.commit());
    f.write("src/product.ts", "export const enabled = true;");
    const candidate = f.commit();
    const input = {
      rootDir: f.root,
      repository: "example/project",
      tag: "v" + version,
      targetSha: candidate,
      toolingRoot: f.root,
    };
    expect(() => checkFinalReleaseNotes(input)).toThrow("- " + candidate + " freeze notes");
    f.writeSelected(clean + " Refreshed notes.", clean, false, candidate);
    expect(() => checkFinalReleaseNotes(input)).toThrow("- " + candidate + " freeze notes");
    f.commit();
    expect(() => checkFinalReleaseNotes(input)).toThrow("- " + candidate + " freeze notes");
    expect(loadPublicationReleaseNotes(input).section).not.toContain("Refreshed notes.");
  });

  it("allows updating just the selected contribution record and rejects edits to another release", () => {
    const f = createFixture();
    f.writeSelected(clean, clean, true, f.targetSha);
    f.write("package.json", '{"files":[]}');
    f.write("src/product.ts", "export const enabled = true;");
    const candidate = f.commit();
    const input = { rootDir: f.root, repository: "example/project", tag: "v" + version };
    expect(() => checkFinalReleaseNotes({ ...input, targetSha: candidate })).toThrow(
      "changes still need a decision",
    );
    const record = "CHANGELOG/records/" + version + ".md";
    f.write(
      record,
      f
        .git("show", candidate + ":" + record)
        .replace(/(?<=\.\.)[a-f0-9]{40}(?= history:)/u, candidate),
    );
    const refreshed = f.commit();
    expect(() => checkFinalReleaseNotes({ ...input, targetSha: refreshed })).not.toThrow();
    f.write("CHANGELOG/2026.7.1.md", "## 2026.7.1\n\n- Rewritten history.\n");
    expect(() => checkFinalReleaseNotes({ ...input, targetSha: f.commit() })).toThrow(
      "Unexpected release changelog delta after the notes audit: CHANGELOG/2026.7.1.md",
    );
  });

  it.each([1, 2])("checks provenance in a depth-%s clone without fetching history", (depth) => {
    const f = createFixture();
    const seed = f.git("rev-parse", "HEAD^");
    const shallow = tempDirs.make("openclaw-shallow-changelog-");
    f.git("clone", "--depth=" + depth, "--no-tags", pathToFileURL(f.root).href, shallow);
    const git = fixtureGit(shallow, "Release Fixture", "release-fixture@example.com", true);
    if (depth === 1) {
      git("fetch", "--depth=1", "origin", seed);
      expect(() => f.validate(undefined, undefined, shallow)).toThrow(/shallow.*fetch.*history/iu);
      expect(git("rev-parse", "--is-shallow-repository")).toBe("true");
      expect(git("rev-list", "--count", "HEAD")).toBe("1");
      git("fetch", "--unshallow", "origin");
    }
    expect(f.validate(undefined, undefined, shallow).releaseNotesProvenance.status).toBe("passed");
  });

  it("still rejects a genuinely unrelated contribution record base", () => {
    const f = createFixture(version, false);
    const seed = f.git("rev-parse", "HEAD^");
    const unrelated = f.git("commit-tree", "HEAD^{tree}", "-m", "unrelated history");
    f.write(
      "CHANGELOG.md",
      readFileSync(join(f.root, "CHANGELOG.md"), "utf8").replace(seed + "..", unrelated + ".."),
    );
    const target = f.commit();
    expect(() => f.validate(undefined, target)).toThrow(
      "contribution record base " + unrelated + " is not an ancestor of recorded target " + seed,
    );
  });

  it.each([true, false])("ignores archived bot credits with split=%s", (split) => {
    const f = createFixture(version, split);
    const result = f.validate();
    expect(result.releaseNotesCheck.status).toBe("passed");
    expect(result.releaseNotesProvenance.status).toBe("passed");
    const lint = spawnSync(process.execPath, [checker], { cwd: f.root, encoding: "utf8" });
    expect(lint.status, lint.stderr).toBe(1);
    expect(lint.stderr).toContain(
      split ? "CHANGELOG/2026.7.1.md:3 uses Thanks @codex" : "uses Thanks @codex",
    );
  });

  it.each([true, false])("rejects selected notes bot credits with split=%s", (split) => {
    const f = createFixture(version, split);
    f.writeSelected(bad);
    const target = f.commit();
    expect(() => f.validate(undefined, target)).toThrow(
      split ? `CHANGELOG/${version}.md:3 uses Thanks @codex` : "CHANGELOG.md:3 uses Thanks @codex",
    );
  });

  it("rejects bot credits in the selected frozen record before rendering", () => {
    const f = createFixture();
    f.writeSelected(clean, bad, true);
    const target = f.commit();
    expect(() => f.validate(undefined, target)).toThrow(
      `CHANGELOG/records/${version}.md:9 uses Thanks @codex`,
    );
  });

  it.each(["2026.8.1-beta.2", "2026.8.1-1"])("selects dedicated %s notes", (selected) => {
    const f = createFixture(selected);
    f.write("CHANGELOG/" + version + ".md", "## " + version + "\n\n" + bad + "\n");
    const target = f.commit();
    expect(f.validate("v" + selected, target).releaseNotesCheck.status).toBe("passed");
    f.writeSelected(bad);
    const rejected = f.commit();
    expect(() => f.validate("v" + selected, rejected)).toThrow(
      `CHANGELOG/${selected}.md:3 uses Thanks @codex`,
    );
  });

  it("preserves correction fallback to legacy base notes", () => {
    const result = createFixture(version, false).validate("v2026.8.1-1");
    expect(result.releaseNotesCheck.status).toBe("passed");
  });

  it("preserves rejection of beta notes without a dedicated heading", () => {
    expect(() => createFixture(version, false).validate("v2026.8.1-beta.2")).toThrow(
      "does not contain ## 2026.8.1-beta.2",
    );
  });

  it("reads the immutable target rather than HEAD or dirty worktree notes", () => {
    const f = createFixture();
    f.writeSelected(bad);
    const badTarget = f.commit();
    f.writeSelected(clean);
    expect(f.validate().releaseNotesCheck.status).toBe("passed");
    expect(() => f.validate(undefined, badTarget)).toThrow(
      `CHANGELOG/${version}.md:3 uses Thanks @codex`,
    );
  });
});

describe("fixes the previous stable shipped", () => {
  function lines() {
    const root = tempDirs.make("openclaw-dropped-fixes-");
    const git = fixtureGit(root, "Release Fixture", "release-fixture@example.com", true);
    const commit = (file: string, text: string, subject: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
      git("add", file);
      git("commit", "-qm", subject);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "--initial-branch=main");
    commit("package.json", '{"files":["scripts/postinstall.mjs","skills/"]}\n', "seed history");
    git("checkout", "-qb", "release/2026.8.1");
    commit("src/carried.ts", "carried\n", "fix: keep replies threaded (#11)");
    commit("src/dropped.ts", "dropped\n", "fix: keep updates settled (#12)");
    commit("test/flaky.test.ts", "retry\n", "test: stop a flaky retry (#13)");
    const bundled = commit(
      "skills/repair/SKILL.md",
      "shipped instructions\n",
      "fix: repair advice (#18)",
    );
    commit(".agents/skills/check/scripts/fixture.mjs", "test only\n", "test: add replay fixture");
    const direct = commit("scripts/postinstall.mjs", "install\n", "fix: finish installs");
    commit("src/adapted.ts", "old fix\n", "fix: handle queued work (#17)");
    commit("src/undone.ts", "undone\n", "fix: try a change (#15)");
    git("revert", "--no-edit", "HEAD");
    commit("src/restored.ts", "restored\n", "fix: restore a change (#16)");
    git("revert", "--no-edit", "HEAD");
    git("revert", "--no-edit", "HEAD");
    git("tag", "v2026.8.1");
    git("checkout", "-q", "main");
    git("checkout", "-qb", "release/2026.8.2");
    commit("src/adapted.ts", "different implementation\n", "fix: route queued work (#24)");
    commit("src/carried.ts", "carried\n", "fix: thread replies again (#20)");
    commit("src/dropped.ts", "dropped\n", "fix: keep updates settled (#12)");
    git("revert", "--no-edit", "HEAD");
    commit("skills/repair/SKILL.md", "shipped instructions\n", "fix: repair advice (#18)");
    git("rm", "skills/repair/SKILL.md");
    git("commit", "-qm", "restore previous instructions");
    const target = git("rev-parse", "HEAD");
    git("tag", "v2026.8.5");
    const check = (tag: string, targetSha: string, record = "") =>
      validateStableCarry({ rootDir: root, tag, targetSha, record, previous: "v2026.8.1" });
    return { git, commit, check, target, direct, bundled, root };
  }

  it("blocks a new line until each dropped shipped-code fix is carried by content or named", () => {
    const f = lines();
    const blocked = () => f.check("v2026.8.6", f.target);
    for (const id of ["#12", "#16", "#18", f.direct]) {
      expect(blocked).toThrow(`- ${id} fix:`);
    }
    const named = `Not carried from v2026.8.1 #12: superseded.\nNot carried from v2026.8.1 ${f.direct}: moved.\nNot carried from v2026.8.1 #16: kept out.\nNot carried from v2026.8.1 ${f.bundled}: replaced.`;
    expect(f.check("v2026.8.6", f.target, named)).toEqual([
      expect.stringContaining("not verified: #17"),
    ]);
    f.commit("src/dropped.ts", "dropped\n", "fix: settle updates (#21)");
    f.commit("src/restored.ts", "restored\n", "fix: restore again (#23)");
    f.commit("skills/repair/SKILL.md", "shipped instructions\n", "fix: restore advice");
    const carried = f.commit("scripts/postinstall.mjs", "install\n", "fix: install (#22)");
    expect(() => f.check("v2026.8.6", carried)).not.toThrow();
  });

  it("passes a patch release on the previous stable's line", () => {
    const f = lines();
    f.git("checkout", "-q", "v2026.8.1");
    expect(() =>
      f.check("v2026.8.2", f.commit("src/patch.ts", "patch\n", "fix: patch (#30)")),
    ).not.toThrow();
  });

  it("checks both sides of a carry range and fetches only for shallow history", () => {
    const f = lines();
    const shallow = tempDirs.make("openclaw-shallow-carry-");
    f.git(
      "clone",
      "--no-tags",
      "--depth=1",
      "--branch=release/2026.8.2",
      pathToFileURL(f.root).href,
      shallow,
    );
    const git = fixtureGit(shallow, "Release Fixture", "release-fixture@example.com", true);
    git("fetch", "--no-tags", "--depth=1", "origin", "refs/tags/v2026.8.1:refs/tags/v2026.8.1");
    const [behind, ahead] = f
      .git("rev-list", "--left-right", "--count", "v2026.8.1..." + f.target)
      .trim()
      .split("\t");
    const bin = tempDirs.make("openclaw-shallow-carry-gh-");
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nprintf '%s\n' \"$MOCK_COMPARISON\"\n", {
      mode: 0o700,
    });
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    vi.stubEnv("GITHUB_REPOSITORY", "openclaw/openclaw");
    const comparison = {
      ahead_by: Number(ahead),
      behind_by: Number(behind),
      merge_base_commit: { sha: f.git("merge-base", "v2026.8.1", f.target) },
    };
    vi.stubEnv("MOCK_COMPARISON", JSON.stringify(comparison));
    const carry = {
      rootDir: shallow,
      tag: "v2026.8.6",
      targetSha: f.target,
      previous: "v2026.8.1",
      record: "",
    };
    expect(() => validateStableCarry(carry)).toThrow(
      "shallow boundary intersects the commit range",
    );
    expect(() => validateStableCarry({ ...carry, fetchHistory: true })).toThrow("- #12 fix:");
    const complete = { ...carry, rootDir: f.root, fetchHistory: true };
    expect(() => validateStableCarry(complete)).toThrow("- #12 fix:");
    vi.stubEnv("MOCK_COMPARISON", JSON.stringify({ ...comparison, ahead_by: Number(ahead) + 1 }));
    expect(() => validateStableCarry(complete)).toThrow(
      "Stable release range does not match the complete GitHub comparison",
    );
  });
});
