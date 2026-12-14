import { describe, expect, it, vi } from "vitest";
import { subtractShippedPullRequests } from "../../.agents/skills/openclaw-changelog-update/scripts/verify-release-notes.mjs";
import { validateCandidateChangelogProvenance } from "../../scripts/lib/release-candidate-changelog.mts";
import { loadChangelogShippedBaseline } from "../../scripts/lib/release-changelog-baseline.mts";
import { formatShippedBaselineExclusions } from "../../scripts/render-github-release-notes.mts";

const { git, loadChangelog } = vi.hoisted(() => ({
  git: vi.fn<(file: string, args: string[]) => string>(),
  loadChangelog: vi.fn<() => string>(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: git,
}));
vi.mock("../../scripts/lib/release-changelog.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/release-changelog.mjs")>()),
  loadChangelogCollection: loadChangelog,
}));

const tag = "v2026.12.10";
const peeled = "0f68edcaed4adacaf1ce2df4d887bf603949b664";
const carrier = "c2eb848a8bf97cc5c4c4eaa7d0fd4a0e222d91b3";
const sourceTrailer = "Source PR: https://github.com/openclaw/openclaw/pull/218671";
const other = "a".repeat(40);
const target = "b".repeat(40);

describe("the audited Astra omission in the shipped baseline", () => {
  it.each([
    { name: "exact release", ref: tag, commit: peeled, parent: carrier, credited: true },
    { name: "wrong tag", ref: "v2026.12.10-beta.1", commit: peeled, parent: carrier },
    { name: "wrong peeled commit", ref: tag, commit: other, parent: carrier },
    { name: "wrong carrier", ref: tag, commit: peeled, parent: other },
    {
      name: "wrong trailer",
      ref: tag,
      commit: peeled,
      parent: carrier,
      trailer: "Source PR: #218671",
    },
  ])(
    "keeps generation and protected validation in sync for $name",
    ({ ref, commit, parent, trailer = sourceTrailer, credited = false }) => {
      const record = (version: string, pr: number, exclusions = "") =>
        [
          "## " + version,
          "",
          "### Complete contribution record",
          "",
          "This audited record covers the complete " +
            ref +
            ".." +
            target +
            " history: 1 merged PR.",
          exclusions,
          "",
          "#### Pull requests",
          "",
          "- **PR #" + pr + "** fix: example.",
        ].join("\n");
      loadChangelog.mockReturnValue(record(ref.slice(1), 101));
      git.mockReset().mockImplementation((_, args) => {
        switch (args.join(" ")) {
          case "rev-parse --verify refs/tags/" + ref + "^{commit}":
            return commit;
          case "show -s --format=%P " + peeled:
            return parent;
          case "show -s --format=%B " + carrier:
            return "feat: stable backport\n\n" + trailer;
          case "log --format=%H%x1f%s%x1f%an%x1f%ae%x1f%B%x1e " + commit + ".." + target:
          case "log --format=%H%x1f%s%x1f%an%x1f%ae%x1f%B%x1e " + target + ".." + commit:
            return "";
          default:
            throw new Error("Unexpected Git call: " + args.join(" "));
        }
      });

      const baseline = loadChangelogShippedBaseline(ref, process.cwd(), target);
      expect(baseline.pullRequests).toEqual(new Set(credited ? [101, 218671] : [101]));
      expect(loadChangelogShippedBaseline(ref).pullRequests).toEqual(baseline.pullRequests);
      const source = {
        pullRequests: new Set([218671, 221787]),
        references: [218671, 221787],
        activeCommits: [],
      };
      const exclusions = subtractShippedPullRequests(source, [baseline]);
      expect([...source.pullRequests]).toEqual(credited ? [221787] : [218671, 221787]);
      const verify = (exclusionLine: string) =>
        validateCandidateChangelogProvenance({
          changelog: record("2026.12.11", 221787, exclusionLine),
          version: "2026.12.11",
          tag: "v2026.12.11",
          targetSha: target,
          isAncestor: () => true,
          // Exercise the shared baseline inventory, not the separate legacy evidence fallback.
          loadShippedHistoryPullRequests: () => new Set(),
        });
      const claimed = formatShippedBaselineExclusions([{ ref, count: 1, pullRequests: [218671] }]);
      if (credited) {
        expect(formatShippedBaselineExclusions(exclusions.baselines)).toBe(claimed);
        expect(verify(claimed).status).toBe("passed");
      } else {
        expect([...exclusions.pullRequests]).toEqual([]);
        expect(() => verify(claimed)).toThrow("lists PRs absent from shipped baseline " + ref);
      }
    },
  );
});
