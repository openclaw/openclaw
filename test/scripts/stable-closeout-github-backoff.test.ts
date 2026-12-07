import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { resolveWorkflowBash } from "../helpers/workflow-bash.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
describe.skipIf(process.platform === "win32")("stable closeout push selection", () => {
  const workflow = parse(
    readFileSync(".github/workflows/openclaw-stable-main-closeout.yml", "utf8"),
  );
  const installers = ["resolve", "verify"].map((job) =>
    workflow.jobs[job].steps.find(
      (step: { name: string }) => step.name === "Install GitHub API backoff helper",
    ),
  );
  const helper: string = installers[0].run.split("<<'BASH'\n")[1]?.split("\nBASH")[0];
  let bash: string;
  beforeAll(() => {
    bash = resolveWorkflowBash();
  });

  it.each([
    ["v2026.9.6", false, ["v2026.9.6", "v2026.9.6"]],
    ["v2026.9.6-2", false, ["v2026.9.6-2", "v2026.9.6"]],
    ["v2026.9.6", true, []],
  ] as const)("scopes push closeout to %s (prerelease: %s)", (tagName, isPrerelease, downloads) => {
    const root = tempDirs.make("closeout-push-");
    mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
    copyFileSync(
      "scripts/lib/release-version.mjs",
      path.join(root, "scripts/lib/release-version.mjs"),
    );
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2026.9.6" }));
    writeFileSync(path.join(root, "github-api-backoff.sh"), helper);
    const output = path.join(root, "output");
    const resolve = workflow.jobs.resolve.steps.find(
      (step: { id?: string }) => step.id === "inputs",
    );
    const script = [
      "gh() {",
      '  case "$1 $2" in',
      '    "release list") printf \'%s\\n\' "$RELEASES" ;;',
      '    "api "*) local version="${2##*ref=v}"; printf \'{"version":"%s"}\' "${version%%-*}" | base64 ;;',
      '    "release download") printf \'%s\\n\' "$3" ;;',
      "    *) return 99 ;;",
      "  esac",
      "}",
      resolve.run,
    ].join("\n");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        EVENT_NAME: "push",
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "fixture/repo",
        RUNNER_TEMP: root,
        TRIGGER_SHA: "a".repeat(40),
        RELEASES: JSON.stringify([
          { tagName: "v2026.10.1", isPrerelease: false, publishedAt: "2026-10-01T00:00:00Z" },
          { tagName, isPrerelease, publishedAt: "2026-09-06T00:00:00Z" },
        ]),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n").filter(Boolean)).toEqual(downloads);
    // Downloads are stubbed without evidence; either path must stop before verification.
    expect(readFileSync(output, "utf8")).toBe("should_closeout=false\n");
  });
});
