import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { collectSyncedFolderFindings } from "./audit-extra.sync.js";

describe("security audit synced folder findings", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.restoreAllMocks());

  it.each(["iCloud", "Dropbox", "Google Drive", "GoogleDrive", "OneDrive"])(
    "keeps detecting paths containing %s",
    (provider) => {
      const findings = collectSyncedFolderFindings({
        cfg: {},
        env: {},
        stateDir: path.join("/Users/test", provider, ".openclaw"),
        configPath: "/Users/test/local/openclaw.json",
      });
      expect(findings).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
    },
  );

  it.each([
    "state",
    "config",
    "agent",
    "cloud storage",
    "relocated home",
    "neither",
    "unrelocated",
  ] as const)("checks paths against the macOS account home (%s)", (synced) => {
    const home = fs.realpathSync(tempDirs.make("openclaw-audit-home-"));
    const relocatedHome = path.join(home, "relocated");
    const cloudDocs = ["Library", "Mobile Documents", "com~apple~CloudDocs", "x"];
    const icloud = path.join(home, ...cloudDocs);
    const cloudStorage = path.join(home, "Library", "CloudStorage", "Box-Box", "x");
    const local = path.join(home, "local");
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(os, "homedir").mockReturnValue(synced === "unrelocated" ? home : relocatedHome);
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: home });

    const statePaths = {
      state: icloud,
      config: local,
      agent: local,
      "cloud storage": cloudStorage,
      "relocated home": path.join(relocatedHome, ...cloudDocs),
      neither: local,
      unrelocated: icloud,
    };

    const findings = collectSyncedFolderFindings({
      cfg: synced === "agent" ? { agents: { entries: { work: { agentDir: icloud } } } } : {},
      env: {},
      stateDir: statePaths[synced],
      configPath: path.join(synced === "config" ? icloud : local, "openclaw.json"),
    });

    if (synced === "neither" || synced === "relocated home") {
      expect(findings).toEqual([]);
    } else {
      expect(findings).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
    }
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
