import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadChangelogShippedBaseline,
  loadShippedBaselineEvidencePullRequests,
} from "../../scripts/lib/release-changelog-baseline.mts";
import { loadChangelogCollection } from "../../scripts/lib/release-changelog.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("../../scripts/lib/release-changelog.mjs", () => ({ loadChangelogCollection: vi.fn() }));

const execGit = vi.mocked(execFileSync);
const collection = vi.mocked(loadChangelogCollection);
const tag = "v2026.11.33";
const tagObject = "bddb4b6b009d3550943450fa2f07f47fbd8e5d2a";
const peel = "72829c9f19d39b798a68fbd3d0a41d2fdfd6857c";
const otherCommit = "a".repeat(40);

function record(version: string) {
  return [
    `## ${version}`,
    "### Complete contribution record",
    `This audited record covers the complete v2026.10.34..${otherCommit} history: 2 in-range PRs + 0 retained seed-only PRs = 2 unique PRs.`,
    "#### Pull requests",
    "- **PR #1**",
  ].join("\n\n");
}

beforeEach(() => {
  execGit.mockReset();
  collection.mockReset();
});

describe("the exact 2026.11.33 shipped record correction", () => {
  it.each([
    [otherCommit, peel],
    [tagObject, otherCommit],
  ])("rejects an unexpected tag object or peel (%s, %s)", (object, commit) => {
    execGit.mockReturnValueOnce(object).mockReturnValueOnce(commit);
    expect(() => loadChangelogShippedBaseline(tag)).toThrow(
      "unexpected tag object or peeled commit",
    );
    expect(collection).not.toHaveBeenCalled();
  });

  it("rejects different raw split record bytes at the pinned tag", () => {
    const altered = record("2026.11.33");
    execGit.mockReturnValueOnce(tagObject).mockReturnValueOnce(peel);
    execGit.mockReturnValueOnce(Buffer.from(altered));
    collection.mockReturnValueOnce(altered);
    expect(() => loadChangelogShippedBaseline(tag)).toThrow("unexpected split record bytes");
    expect(collection).toHaveBeenCalledWith({
      rootDir: process.cwd(),
      ref: peel,
      recordsOnly: true,
    });
  });

  it("requires the same tag binding when validating candidate exclusion evidence", () => {
    execGit.mockReturnValueOnce(otherCommit).mockReturnValueOnce(peel);
    expect(() => loadShippedBaselineEvidencePullRequests(tag)).toThrow(
      "unexpected tag object or peeled commit",
    );
    expect(collection).not.toHaveBeenCalled();
  });

  it("keeps the strict row-count failure for another release", () => {
    execGit.mockReturnValueOnce(otherCommit);
    collection.mockReturnValueOnce(record("2026.11.32"));
    expect(() => loadChangelogShippedBaseline("v2026.11.32")).toThrow(
      "contribution record row count 1 != 2",
    );
  });
});
