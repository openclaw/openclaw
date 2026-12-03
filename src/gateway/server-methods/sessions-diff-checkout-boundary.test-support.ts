import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveGatewaySessionDiffCwd } from "../../sessions/session-diff-local-checkout.js";
import { captureSessionDiffBaseline } from "../../sessions/session-diff.js";
import type { loadSessionDiff } from "./sessions-diff.js";
import { git, initRepo } from "./sessions-diff.test-support.js";

export function registerCheckoutBoundaryDiffTests({
  tempDir,
  mockSession,
  requestDiff,
  antigravityExport,
  readDiff,
}: {
  tempDir: (prefix: string) => string;
  mockSession: (cwd: string) => void;
  requestDiff: (params: Record<string, unknown>) => Promise<unknown>;
  antigravityExport: { root?: string };
  readDiff: () => ReturnType<typeof loadSessionDiff>;
}): void {
  it.skipIf(process.platform !== "linux").each(["direct path", "symlink alias"])(
    "refuses Gateway Git on an Antigravity Full export via its %s",
    async (spelling) => {
      const root = tempDir("openclaw-agy-export-");
      const checkout = path.join(root, "checkout");
      fs.mkdirSync(checkout);
      initRepo(checkout);
      const marker = path.join(checkout, ".git", "clean-filter-ran");
      fs.writeFileSync(path.join(checkout, ".gitattributes"), "untracked.txt filter=canary\n");
      git(checkout, "add", ".gitattributes");
      git(checkout, "commit", "-qm", "attributes");
      git(checkout, "config", "filter.canary.clean", "touch .git/clean-filter-ran && cat");
      fs.writeFileSync(path.join(checkout, "untracked.txt"), "synthetic change\n");
      const cwd =
        spelling === "direct path"
          ? checkout
          : path.join(tempDir("openclaw-agy-alias-"), "checkout");
      if (cwd !== checkout) {
        fs.symlinkSync(checkout, cwd, "dir");
      }
      mockSession(cwd);
      const sessionKey = "agent:main:s1";
      antigravityExport.root = root;
      try {
        expect(await requestDiff({ sessionKey })).toEqual([
          {
            ok: true,
            payload: {
              sessionKey,
              files: [],
              additions: 0,
              deletions: 0,
              unavailableReason: "not_git",
            },
          },
        ]);
        expect(await captureSessionDiffBaseline({ cwd, sessionId: "s1" })).toBeUndefined();
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        antigravityExport.root = undefined;
      }
      // The same real Git path on an ordinary checkout does run this inert canary.
      expect(await requestDiff({ sessionKey })).toMatchObject([
        { ok: true, payload: { files: [{ path: "untracked.txt" }] } },
      ]);
      expect(fs.existsSync(marker)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "refuses an Antigravity Full export bind alias",
    async () => {
      const root = tempDir("openclaw-agy-export-");
      const alias = tempDir("openclaw-agy-bind-");
      const differentSource = tempDir("openclaw-agy-independent-");
      const fixtureMounts = [
        "40 1 8:9 / " + root + " rw - ext4 /dev/fixture rw",
        "41 1 8:9 /checkout " + alias + " rw - ext4 /dev/fixture rw",
        "42 1 8:10 / " + differentSource + " rw - ext4 /dev/other rw",
      ].join("\n");
      const readFile = fsp.readFile;
      const mountinfo = vi
        .spyOn(fsp, "readFile")
        .mockImplementation((...args) =>
          args[0] === "/proc/self/mountinfo" ? Promise.resolve(fixtureMounts) : readFile(...args),
        );
      antigravityExport.root = root;
      try {
        await expect(resolveGatewaySessionDiffCwd(alias)).resolves.toBeUndefined();
        await expect(resolveGatewaySessionDiffCwd(differentSource)).resolves.toBe(differentSource);
      } finally {
        antigravityExport.root = undefined;
        mountinfo.mockRestore();
      }
    },
  );

  it("withholds patch content for hardlinked files pointing outside the checkout", async () => {
    const checkout = tempDir("openclaw-checkout-");
    const secretFile = path.join(tempDir("openclaw-secret-"), "secret.txt");
    const trackedFile = path.join(checkout, "tracked.txt");
    fs.writeFileSync(secretFile, "TOP SECRET VALUE\n");
    initRepo(checkout);
    fs.writeFileSync(trackedFile, "original\n");
    git(checkout, "add", "tracked.txt");
    git(checkout, "commit", "-qm", "add tracked");
    fs.linkSync(secretFile, path.join(checkout, "leak.txt"));
    fs.rmSync(trackedFile);
    fs.linkSync(secretFile, trackedFile);
    mockSession(checkout);
    const result = await readDiff();
    expect(JSON.stringify(result)).not.toContain("TOP SECRET VALUE");
    for (const name of ["leak.txt", "tracked.txt"]) {
      const file = result.files.find((entry) => entry.path === name);
      expect(file?.patch).toBeUndefined();
      expect(file?.truncated).toBe(true);
    }
  });
}
