import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { createNestedGitEnv, writeJsonFile } from "../helpers/temp-repo.js";
import { fixtureGit } from "./release-publish.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const parentEnv = {
  GITHUB_REF: "refs/tags/release-publish/aaaaaaaaaaaa-1",
  PARENT_WORKFLOW_SHA: "a".repeat(40),
};
function files(root: string) {
  return {
    read: (name: string) => fs.readFileSync(join(root, name), "utf8"),
    write(this: void, name: string, content: string) {
      const path = join(root, name);
      fs.writeFileSync(path, content);
      return path;
    },
    json: (name: string, content: unknown) => writeJsonFile(join(root, name), content),
  };
}
function runBash(root: string, script: string, env: NodeJS.ProcessEnv, shell = "bash") {
  return spawnSync(shell, ["-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...parentEnv, ...env, RUNNER_TEMP: root },
  });
}
const workflow = parse(fs.readFileSync(".github/workflows/openclaw-release-publish.yml", "utf8"));
const frozenNotes = (version: string) => `## ${version}\n\n### Fixes\n\n- Frozen release fix.`;

it.each(
  ["attach_or_verify_release_asset", "replace_release_asset"].flatMap((operation) =>
    ["current", "moved", "missing"].map((tagState) => ({ operation, tagState })),
  ),
)("allows $operation only for the current release tag ($tagState)", ({ operation, tagState }) => {
  const root = createTempDir("release-publish-asset-tag-");
  const mutations = join(root, "mutations");
  const asset = join(root, "manifest.json");
  fs.writeFileSync(asset, "{}");
  const result = runBash(
    root,
    `
source "$OWNER_SCRIPT"
git() {
  [[ "$TAG_STATE" != missing ]] || return 0
  local commit="$TARGET_SHA"
  [[ "$TAG_STATE" != moved ]] || commit="$MOVED_SHA"
  printf '%s\\t%s\\n' "$commit" "refs/tags/$RELEASE_TAG"
}
gh() {
  case "$1 $2" in
    "release view") printf '{"assets":[]}\\n' ;;
    "release upload") printf 'uploaded\\n' >> "$MUTATIONS" ;;
    *) return 2 ;;
  esac
}
"$OPERATION" "$ASSET" manifest.json
`,
    {
      PATH: process.env.PATH,
      OWNER_SCRIPT: resolve("scripts/lib/release-publish-children.sh"),
      RELEASE_TAG: "v2026.11.2",
      GITHUB_REPOSITORY: "fixture/repository",
      TARGET_SHA: "a".repeat(40),
      MOVED_SHA: "b".repeat(40),
      OPERATION: operation,
      TAG_STATE: tagState,
      ASSET: asset,
      MUTATIONS: mutations,
    },
    process.platform === "darwin" ? "/bin/bash" : "bash",
  );
  const current = tagState === "current";
  expect(result.status, result.stderr).toBe(current ? 0 : 1);
  expect(fs.existsSync(mutations)).toBe(current);
  if (current) {
    expect(fs.readFileSync(mutations, "utf8")).toBe("uploaded\n");
  } else {
    expect(result.stderr).toContain(tagState === "missing" ? "no longer exists" : "moved");
  }
});

function publicationFixture(releaseVersion = "2026.9.4") {
  const root = fs.realpathSync(createTempDir("release-publish-historical-tooling-"));
  const io = files(root);
  const repository = resolve(".");
  fs.mkdirSync(join(root, "scripts"));
  io.write("scripts/render-github-release-notes.mts", 'throw Error("frozen target");\n');
  io.write("CHANGELOG.md", "# Changelog\n\n" + frozenNotes(releaseVersion) + "\n");
  const git = fixtureGit(root, "OpenClaw Test", "test@openclaw.invalid");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "historical release");
  const targetSha = git("rev-parse", "HEAD");
  io.write("CHANGELOG.md", "Working tree content must not be published.\n");
  fs.mkdirSync(join(root, ".release-harness/scripts/lib"), { recursive: true });
  io.json(".release-harness/package.json", { version: "2026.9.5" });
  // The publisher harness is its own pinned checkout, not part of the candidate.
  const publisherNotes =
    frozenNotes(releaseVersion) +
    "\n\n### Complete contribution record\n\n" +
    "This audited record covers the complete v2026.9.3.." +
    targetSha +
    " history: 0 merged PRs.";
  io.write(".release-harness/CHANGELOG.md", publisherNotes + "\n");
  const harnessGit = fixtureGit(
    join(root, ".release-harness"),
    "OpenClaw Test",
    "test@openclaw.invalid",
  );
  harnessGit("init", "-q");
  harnessGit("add", "CHANGELOG.md", "package.json");
  harnessGit("commit", "-qm", "pinned publisher");
  for (const source of [
    "scripts/render-github-release-notes.mts",
    "scripts/check-release-publication-notes.mts",
    "scripts/tsx.mjs",
    "scripts/lib/tsx-cli-shim.mjs",
    "scripts/lib/local-check-runtime.mts",
    "scripts/lib/managed-cleanup-handoff.mts",
    "scripts/openclaw-npm-extended-stable-release.mjs",
    "scripts/plugin-sdk-api-release-evidence.mjs",
    "scripts/lib/release-changelog.mjs",
    "scripts/lib/arg-utils.runtime.mjs",
    "scripts/lib/release-notes-compaction.mjs",
    "scripts/lib/release-version.mjs",
    "scripts/lib/release-publish-children.sh",
  ]) {
    fs.copyFileSync(join(repository, source), join(root, ".release-harness", source));
  }
  for (const source of [
    "scripts/full-release-validation-policy.mjs",
    "scripts/lib/release-manifest-waivers.mts",
  ]) {
    fs.symlinkSync(join(repository, source), join(root, ".release-harness", source));
  }
  // Publication installs tooling in the harness, then links the frozen target cwd to it.
  fs.symlinkSync(
    join(repository, "node_modules"),
    join(root, ".release-harness/node_modules"),
    "dir",
  );
  fs.symlinkSync(".release-harness/node_modules", join(root, "node_modules"), "dir");
  const bin = join(root, "bin");
  fs.mkdirSync(bin);
  io.json("bin/package.json", { type: "commonjs" });
  fs.writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[3]?.endsWith("/releases/latest")) { console.log("v2026.9.6"); process.exit(0); }
require("node:assert/strict").deepEqual(process.argv.slice(2), ["api", "repos/openclaw/openclaw/contents/package.json?ref=refs/heads/main", "--jq", ".content"]);
process.stdout.write(fs.readFileSync(process.env.GITHUB_WORKSPACE + "/.release-harness/package.json").toString("base64"));
`,
    { mode: 0o755 },
  );
  const env = {
    ...createNestedGitEnv(),
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_WORKSPACE: root,
    GITHUB_REPOSITORY: "fixture/repository",
    RELEASE_TAG: `v${releaseVersion}`,
    RELEASE_NPM_DIST_TAG: "latest",
    TARGET_SHA: targetSha,
    PARENT_WORKFLOW_SHA: harnessGit("rev-parse", "HEAD"),
  };
  return {
    root,
    targetSha,
    publisherNotes,
    ...io,
    run: (script: string, overrides: NodeJS.ProcessEnv = {}, shell = "bash") =>
      runBash(root, script, { ...env, ...overrides }, shell),
  };
}

it("blocks publication at target resolution when the publisher audits an older commit", () => {
  const { root, targetSha, publisherNotes, write, run } = publicationFixture();
  const step = workflow.jobs.resolve_release_target.steps.find(
    (entry: { name?: string }) =>
      entry.name === "Check publisher notes against the exact release SHA",
  );
  const publisherDir = join(root, ".release-harness");
  const git = fixtureGit(publisherDir, "OpenClaw Test", "test@openclaw.invalid");
  const goodPublisher = git("rev-parse", "HEAD");
  write(".release-harness/CHANGELOG.md", publisherNotes.replace(targetSha, "b".repeat(40)));
  git("commit", "-qam", "stale publisher");
  const stalePublisher = git("rev-parse", "HEAD");
  const check = (publisherSha: string) =>
    run('cd "$GITHUB_WORKSPACE/' + step["working-directory"] + '"\n' + step.run, {
      RELEASE_SHA: targetSha,
      PUBLISHER_SHA: publisherSha,
    });
  // Reuse the actual protected workflow step, with its tooling checkout in the fixture.
  fs.symlinkSync(publisherDir, join(root, ".release-validation-tooling"), "dir");
  const blocked = check(stalePublisher);
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain("must audit the exact release SHA " + targetSha);
  const accepted = check(goodPublisher);
  expect(accepted.status, accepted.stderr).toBe(0);
});

it.each([
  { releaseVersion: "2026.9.4", hasManifest: true },
  { releaseVersion: "2026.9.4", hasManifest: false },
  { releaseVersion: "2026.8.35", hasManifest: false },
])(
  "renders pinned $releaseVersion with manifest=$hasManifest",
  ({ releaseVersion, hasManifest }) => {
    const extended = releaseVersion === "2026.8.35";
    const { root, targetSha, read, write, json, run } = publicationFixture(releaseVersion);
    const prepare = workflow.jobs.publish.steps.find(
      (step: { name?: string }) => step.name === "Prepare GitHub release notes",
    );
    const notes = join(root, "helper-notes.md");
    const proof = write("proof.md", `### Release verification\n\n- Source: ${targetSha}\n`);
    if (hasManifest) {
      json("full-release-validation-manifest.json", {
        childRuns: {},
        childEvidence: {},
        advisoryJobs: [],
      });
    }
    if (!extended) {
      for (const name of [
        "Dispatch publish workflows",
        "Start core npm publication",
        "Complete publish workflows",
      ]) {
        expect(
          workflow.jobs.publish.steps.find((step: { name?: string }) => step.name === name)?.env
            .FULL_RELEASE_VALIDATION_MANIFEST_DIR,
        ).toBe("${{ runner.temp }}/full-release-validation-manifest");
      }
    }
    const result = run(
      extended
        ? prepare.run
        : `
set -euo pipefail
${prepare.run}
source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"
render_github_release_notes "$NOTES_FILE" "$PROOF_FILE"
canonical_release_body_matches "$NOTES_FILE"
`,
      extended
        ? {
            GITHUB_REPOSITORY: "openclaw/openclaw",
            RELEASE_NPM_DIST_TAG: "extended-stable",
          }
        : {
            NOTES_FILE: notes,
            PROOF_FILE: proof,
            RELEASE_EVIDENCE_MODE: "full-release-validation",
            ...(hasManifest ? { FULL_RELEASE_VALIDATION_MANIFEST_DIR: root } : {}),
          },
      process.platform === "darwin" ? "/bin/bash" : "bash",
    );
    expect(result.status, result.stderr).toBe(0);
    const prepared = read("release-notes.md");
    if (extended) {
      expect(
        prepared.startsWith(
          "This is a gateway-only `extended-stable` release, which is our current equivalent to LTS. " +
            "This release is OpenClaw from the end of August 2026, plus critical security updates, " +
            "reliability and performance fixes, and features like new model support. " +
            "The latest version of OpenClaw at the time of this release is " +
            "[2026.9.6](https://github.com/openclaw/openclaw/releases#release-v2026.9.6)\n\n",
        ),
      ).toBe(true);
    } else {
      expect(prepared).toContain("Frozen release fix.");
      expect(read("helper-notes.md")).toBe(`${prepared}\n\n${read("proof.md").trimEnd()}`);
    }
  },
);

it.each<[string, string, string?, string?]>([
  ["draft", "latest", "edit"],
  ["draft", "beta", "edit"],
  ["missing", "latest", "create"],
  ["public", "latest"],
  ["diverged-public", "latest"],
  ["docs", "latest", undefined, "create_or_update_github_release"],
  ["docs", "latest", undefined, "append_release_proof_to_github_release"],
])(
  "prepares %s release on %s without promoting a draft",
  (existing, distTag, command, operation = "create_or_update_github_release") => {
    const docsOwned = existing === "docs";
    const root = createTempDir("release-publish-draft-");
    const commands = join(root, "command");
    const notes = join(root, "notes.md");
    fs.writeFileSync(notes, "Canonical release notes\n");
    const result = runBash(
      root,
      `
source "$OWNER_SCRIPT"
verify_release_tag_target() { :; }
canonical_release_body_matches() { [[ "$EXISTING" != diverged-public ]]; }
gh() {
  if [[ "$1 $2" == "release view" ]]; then
    [[ "$EXISTING" != missing ]] || return 1
    printf '{"isDraft":%s,"body":"%s"}\\n' "$([[ "$EXISTING" == draft ]] && echo true || echo false)" "$RELEASE_BODY"
    return
  fi
  printf '%s\\n' "$@" > "$COMMAND_FILE"
  if [[ "$2" == edit && "$EXISTING" == draft && " $* " == *" --latest "* ]]; then
    echo 'HTTP 422: Latest release cannot be draft or prerelease.' >&2
    return 1
  fi
}
prepared_release_notes_file="$NOTES_FILE"
"$OPERATION"
`,
      {
        ...(docsOwned ? process.env : { PATH: process.env.PATH }),
        OWNER_SCRIPT: resolve("scripts/lib/release-publish-children.sh"),
        EXISTING: existing,
        OPERATION: operation,
        RELEASE_BODY: docsOwned ? "<!-- openclaw-release-publication:docs-v1 -->" : "canonical",
        COMMAND_FILE: commands,
        NOTES_FILE: notes,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        GITHUB_REPOSITORY: "fixture/repository",
        RELEASE_TAG: docsOwned ? "v2026.9.4" : "v2026.9.2",
        RELEASE_NPM_DIST_TAG: distTag,
      },
    );
    expect(result.status, result.stderr).toBe(existing === "diverged-public" || docsOwned ? 1 : 0);
    if (docsOwned) {
      expect(result.stderr).toContain("Release body belongs to post-docs publication");
    }
    if (!command) {
      expect(fs.existsSync(commands)).toBe(false);
      return;
    }
    const args = fs.readFileSync(commands, "utf8").trim().split("\n");
    expect(args.slice(0, 3)).toEqual(["release", command, "v2026.9.2"]);
    expect(args).toContain(notes);
    expect(args).not.toContain("--draft=false");
    if (command === "edit") {
      expect(args.some((arg) => arg.startsWith("--latest"))).toBe(false);
    } else {
      expect(args).toContain("--draft");
      expect(args).toContain("--latest");
    }
  },
);

it.each([
  { state: "missing", body: "canonical", error: undefined },
  { state: "matching", body: "proof", error: undefined },
  { state: "different", body: "canonical", error: "differs from this release run" },
  { state: "missing", body: "different", error: "Public release notes are no longer canonical" },
  { state: "missing", body: "wrong-sha", error: "does not match" },
])("resumes a public release with $state evidence and $body notes", ({ state, body, error }) => {
  const { root, targetSha, publisherNotes: notes, read, write, json, run } = publicationFixture();
  const releaseBody =
    body === "different"
      ? "Unrelated release notes"
      : body === "proof" || body === "wrong-sha"
        ? `${notes}\n\n### Release verification\n\n- release SHA: \`${body === "wrong-sha" ? "b".repeat(40) : targetSha}\``
        : notes;
  const assetName = "openclaw-2026.9.4-release-manifest.json";
  json("release.json", {
    isDraft: false,
    body: releaseBody,
    assets: state === "missing" ? [] : [{ name: assetName }],
    url: "https://github.com/fixture/repository/releases/tag/v2026.9.4",
  });
  write("manifest.json", '{"source":"frozen"}');
  write("full-release-validation-manifest.json", "{}");
  write("existing.json", state === "different" ? '{"source":"changed"}' : '{"source":"frozen"}');
  const result = run(
    `
source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"
verify_release_tag_target() { :; }
gh() {
  case "$1 $2" in
    "release view") cat "$RUNNER_TEMP/release.json" ;;
    "release download")
      local destination=""
      while (( $# > 0 )); do
        if [[ "$1" == --dir ]]; then destination="$2"; break; fi
        shift
      done
      cp "$RUNNER_TEMP/existing.json" "$destination/$ASSET_NAME"
      ;;
    "release upload") printf '%s\\n' "$@" >> "$RUNNER_TEMP/uploads" ;;
    *) echo "Unexpected mutation: $*" >&2; return 1 ;;
  esac
}
prepared_release_notes_file="$RUNNER_TEMP/prepared.md"
render_github_release_notes "$prepared_release_notes_file"
guard_existing_public_release
create_or_update_github_release
attach_or_verify_release_asset "$RUNNER_TEMP/manifest.json" "$ASSET_NAME"
`,
    {
      GITHUB_STEP_SUMMARY: join(root, "summary"),
      PUBLISH_OPENCLAW_NPM: "true",
      RELEASE_NPM_DIST_TAG: "latest",
      RELEASE_EVIDENCE_MODE: "full-release-validation",
      FULL_RELEASE_VALIDATION_MANIFEST_DIR: root,
      ASSET_NAME: assetName,
    },
  );
  expect(result.status, result.stderr).toBe(error ? 1 : 0);
  if (error) {
    expect(result.stderr).toContain(error);
  }
  expect(fs.existsSync(join(root, "uploads"))).toBe(state === "missing" && !error);
  expect(JSON.parse(read("release.json")).body).toBe(releaseBody);
});

it.each([
  { releaseVersion: "2026.9.36", regularStableVersion: "2026.10.8", reason: "" },
  {
    releaseVersion: "2026.9.37",
    regularStableVersion: "2026.11.2",
    reason: "Approved retired-line security fix",
  },
])(
  "resumes canonical extended-stable public page $releaseVersion",
  ({ releaseVersion, regularStableVersion, reason }) => {
    const { root, json, read, run } = publicationFixture(releaseVersion);
    json(".release-harness/package.json", { version: regularStableVersion });
    const publishedStable = "2026.10.9";
    if (!reason) {
      json("release.json", { isDraft: true, body: "Draft awaiting canonical notes." });
    }
    const result = run(
      `
source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"
verify_release_tag_target() { :; }
gh() {
  if [[ "$1 $2" == "release view" ]]; then cat "$RUNNER_TEMP/release.json"; return; fi
  if [[ "$1" == api && "$2" == */releases/latest ]]; then echo "v$PUBLISHED_STABLE"; return; fi
  echo "Unexpected mutation: $*" >&2; return 1
}
prepared_release_notes_file="$RUNNER_TEMP/release-notes.md"
render_github_release_notes "$prepared_release_notes_file"
node -e 'const fs = require("node:fs"); fs.writeFileSync(process.env.RUNNER_TEMP + "/release.json", JSON.stringify({isDraft: false, body: fs.readFileSync(process.env.RUNNER_TEMP + "/release-notes.md", "utf8")}));'
PUBLISHED_STABLE=2026.12.1
guard_existing_public_release
create_or_update_github_release
bash -c 'source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"; render_github_release_notes "$RUNNER_TEMP/rerendered.md"; canonical_release_body_matches "$RUNNER_TEMP/rerendered.md"'
# A fresh recovery run has no prepared notes, but the public notice is immutable.
rm "$prepared_release_notes_file"
render_github_release_notes "$prepared_release_notes_file"
guard_existing_public_release
`,
      {
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        PUBLISH_OPENCLAW_NPM: "true",
        RELEASE_NPM_DIST_TAG: "extended-stable",
        RELEASE_EVIDENCE_MODE: "full-release-validation",
        RETIRED_LINE_PUBLICATION_REASON: reason,
        PUBLISHED_STABLE: publishedStable,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(read("summary")).toContain("existing public page left untouched");
    expect(read("release-notes.md")).toContain(
      `[${publishedStable}](https://github.com/fixture/repository/releases#release-v${publishedStable})`,
    );
    expect(read("rerendered.md")).toBe(read("release-notes.md"));
    json("release.json", {
      isDraft: false,
      body: read("release-notes.md").replace(publishedStable, "2026.12.1"),
    });
    const altered = run(
      `source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"
jq -r .body "$RUNNER_TEMP/release.json" > "$RUNNER_TEMP/altered.md"
canonical_release_body_matches "$RUNNER_TEMP/altered.md"`,
      {
        RELEASE_NPM_DIST_TAG: "extended-stable",
        RELEASE_EVIDENCE_MODE: "full-release-validation",
        RETIRED_LINE_PUBLICATION_REASON: reason,
      },
    );
    expect(altered.status).not.toBe(0);
    expect(altered.stderr).toContain("Release body does not match canonical release notes.");
    expect(read("release-notes.md")).toContain(
      reason ? "retired maintenance line" : "current equivalent to LTS",
    );
  },
);
