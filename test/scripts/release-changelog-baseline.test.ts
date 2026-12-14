import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { loadChangelogShippedBaseline } from "../../scripts/lib/release-changelog-baseline.mts";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("../../scripts/lib/release-changelog.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/release-changelog.mjs")>()),
  loadChangelogCollection: () => `## 2026.12.10

### Complete contribution record

This audited record covers the complete v2026.12.9..main history: 1 merged PR.

#### Pull requests

- **PR #101** fix: example.
`,
}));

const tag = "v2026.12.10";
const peeled = "0f68edcaed4adacaf1ce2df4d887bf603949b664";

it.each([
  { name: "exact tag and peel", ref: tag, commit: peeled, expected: [101, 218671] },
  { name: "wrong tag", ref: "v2026.12.11", commit: peeled, expected: [101] },
  { name: "wrong peel", ref: tag, commit: "a".repeat(40), expected: [101] },
])(
  "corrects the shipped Astra credit only for the audited baseline: $name",
  ({ ref, commit, expected }) => {
    vi.mocked(execFileSync).mockImplementation((_file, args) => {
      expect(args).toEqual(["rev-parse", "--verify", `refs/tags/${ref}^{commit}`]);
      return commit;
    });
    expect(loadChangelogShippedBaseline(ref).pullRequests).toEqual(new Set(expected));
  },
);
