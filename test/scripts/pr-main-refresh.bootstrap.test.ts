import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  describePosix,
  expectWorkflowBinding,
  useMainRefreshFixture,
} from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();

describePosix("native PR main refresh boundaries", () => {
  it("preserves foreign checkout-hook changes when cold review initialization requests a reset", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const hooks = join(f.canonical, ".git", "hooks");
    writeFileSync(
      join(hooks, "post-checkout"),
      "#!/bin/sh\nprintf 'foreign checkout-hook change\\n' > src/subject.ts\n",
      { mode: 0o755 },
    );
    f.git(f.canonical, "config", "core.hooksPath", hooks);
    const result = f.run("review-init");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("foreign state blocks a new transition");
    expect(f.git(f.worktree, "status", "--short")).toBe("M src/subject.ts");
    expect(readFileSync(join(f.worktree, "src/subject.ts"), "utf8")).toBe(
      "foreign checkout-hook change\n",
    );
    expect(f.git(f.canonical, "status", "--short")).toBe("");
  });

  it("uses the private checkpoint after an uninterrupted cold bootstrap while main moves", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    f.git(f.canonical, "checkout", "--detach", f.head);
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    f.configure({ moveAfterFirstFetch: true });
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const result = f.run("review-checkout-main");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("openclaw-pr-timing");
    const phases = Array.from(
      result.stderr.matchAll(/^openclaw-pr-timing phase=(\S+) seconds=\d+\.\d{3}$/gm),
      ([, phase]) => phase,
    ).filter((phase): phase is string => phase !== undefined);
    const expected = [
      "workflow-selection",
      "dependency-collection",
      "operation-lock",
      "github-auth",
      "workflow-qualification",
      "review-checkout-main",
    ];
    expect([...new Set(phases)].filter((phase) => expected.includes(phase))).toEqual(expected);
    expect(
      f
        .events()
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.movedMain, f.movedMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
    expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.head);
    expect(existsSync(join(f.local, "pr-meta.env"))).toBe(false);
    const mode = readFileSync(join(f.local, "review-mode.env"), "utf8");
    expect(mode).toContain("REVIEW_PR_NUMBER=42\n");
    expect(mode).toContain(`REVIEW_BASELINE_SHA=${f.movedMain}\n`);
    expectWorkflowBinding(f, f.main);
    expect(f.git(f.canonical, "for-each-ref", "refs/remotes/origin/main")).toBe("");
  });

  it.each([
    { phase: "qualification", fetchNumber: 1 },
    { phase: "bootstrap", fetchNumber: 2 },
    { phase: "private", fetchNumber: 3 },
  ])(
    "provisions without a local main anchor and retries cold $phase fetch failure",
    ({ fetchNumber }) => {
      const f = fixture();
      f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
      f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
      f.configure({ failFetchAt: fetchNumber });
      const failed = f.run("review-checkout-main");
      const diagnostic = `stdout:\n${failed.stdout.slice(-4000)}\nstderr:\n${failed.stderr.slice(-4000)}`;
      expect(failed.status, diagnostic).not.toBe(0);
      expect(failed.stderr, diagnostic).toContain("fatal: injected main fetch failure");
      expect(existsSync(f.worktree), diagnostic).toBe(fetchNumber === 3);
      const admitted = fetchNumber > 1 ? expectWorkflowBinding(f, f.main) : undefined;
      if (fetchNumber === 3) {
        f.assertPrivateHandoffVerified();
        expect(f.git(f.worktree, "symbolic-ref", "HEAD")).toBe("refs/heads/temp/pr-42");
        expect(f.git(f.canonical, "rev-parse", "refs/heads/temp/pr-42")).toBe(f.main);
        expect(f.git(f.worktree, "write-tree")).toBe(
          f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
        );
        expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      }
      expect(failed.stderr).toContain("Released the operation lock for PR #42");
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
      f.configure({ failFetchAt: 0 });
      const result = f.run("review-checkout-main");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      f.assertPrivateHandoffVerified();
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
      expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.main);
      const binding = expectWorkflowBinding(f, f.main);
      if (admitted) {
        expect(binding).toBe(admitted);
      }
    },
  );
});
