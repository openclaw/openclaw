// Verifies synced-folder security audit findings.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectSyncedFolderFindings } from "./audit-extra.sync.js";

describe("security audit synced folder findings", () => {
  it("warns when state/config look like a synced folder", () => {
    const findings = collectSyncedFolderFindings({
      cfg: {},
      env: {},
      stateDir: "/Users/test/Dropbox/.openclaw",
      configPath: "/Users/test/Dropbox/.openclaw/openclaw.json",
    });

    expect(
      findings.some(
        (finding) => finding.checkId === "fs.synced_dir" && finding.severity === "warn",
      ),
    ).toBe(true);
  });

  it("warns when a resolved custom agent dir is in Dropbox", () => {
    const home = path.resolve("audit-home");
    const stateDir = path.join(home, ".openclaw");
    const findings = collectSyncedFolderFindings({
      cfg: { agents: { entries: { work: { agentDir: "~/Dropbox/work" } } } },
      env: { OPENCLAW_HOME: home },
      stateDir,
      configPath: path.join(stateDir, "openclaw.json"),
    });

    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: "fs.synced_dir",
        severity: "warn",
        detail: expect.stringContaining(path.join(home, "Dropbox", "work")),
      }),
    );
  });
});
