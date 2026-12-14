import { execFileSync } from "node:child_process";
import { beforeEach, expect, it, vi } from "vitest";
import {
  loadChangelogShippedBaseline,
  loadShippedBaselineEvidencePullRequests,
} from "../../scripts/lib/release-changelog-baseline.mts";
import { loadChangelogCollection } from "../../scripts/lib/release-changelog.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("../../scripts/lib/release-changelog.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/release-changelog.mjs")>()),
  loadChangelogCollection: vi.fn(),
}));

const tag = "v2026.11.33";
const published = "72829c9f19d39b798a68fbd3d0a41d2fdfd6857c";
const other = "a".repeat(40);
const git = vi.mocked(execFileSync);

beforeEach(() => {
  vi.resetAllMocks();
});

it("corrects the known provenance only at the published peel", () => {
  const rows = Array.from({ length: 18_454 }, (_, i) => "- **PR #" + (i + 1) + "**");
  vi.mocked(loadChangelogCollection).mockReturnValue(
    [
      "## 2026.11.33",
      "### Complete contribution record",
      "This audited record covers the complete v2026.10.34..6beb8394835aa78372c29120ea6470839c6d102b history: 18,455 in-range PRs + 0 retained seed-only PRs = 18,455 unique PRs.",
      "#### Pull requests",
      ...rows,
    ].join(String.fromCharCode(10)),
  );
  git.mockReturnValueOnce(published).mockReturnValueOnce(other);
  expect(loadChangelogShippedBaseline(tag).pullRequests.size).toBe(18_454);
  expect(() => loadChangelogShippedBaseline(tag)).toThrow(
    "contribution record row count 18454 != 18455",
  );
});

it.each([
  [published, [172287]],
  [other, [172287, 214983]],
])("filters only the published history peel (%s)", (peel, expected) => {
  git.mockReturnValueOnce(peel).mockReturnValueOnce("tagged carrier (#172287); revert #214983");
  expect(loadShippedBaselineEvidencePullRequests(tag)).toEqual(new Set(expected));
});
