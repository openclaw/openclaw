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
        stateDir: path.join("/Users/test", provider, ".openclaw"),
        configPath: "/Users/test/local/openclaw.json",
      });
      expect(findings).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
    },
  );

  it("detects iCloud Drive with an explicit macOS account home", () => {
    const home = fs.realpathSync(tempDirs.make("openclaw-audit-home-"));
    const stateDir = path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "x");
    expect(
      collectSyncedFolderFindings({
        stateDir,
        configPath: path.join(home, "local", "openclaw.json"),
        macAccountHome: home,
      }),
    ).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
  });

  it.each([
    "state",
    "config",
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
      "cloud storage": cloudStorage,
      "relocated home": path.join(relocatedHome, ...cloudDocs),
      neither: local,
      unrelocated: icloud,
    };

    const findings = collectSyncedFolderFindings({
      stateDir: statePaths[synced],
      configPath: path.join(synced === "config" ? icloud : local, "openclaw.json"),
    });

    if (synced === "neither" || synced === "relocated home") {
      expect(findings).toEqual([]);
    } else {
      expect(findings).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
    }
  });
});
