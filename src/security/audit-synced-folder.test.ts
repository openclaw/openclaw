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

  it.each(["state", "config", "neither"])(
    "warns for the macOS iCloud Drive root only when it contains %s",
    (synced) => {
      const home = fs.realpathSync(tempDirs.make("openclaw-audit-home-"));
      const icloud = path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "x");
      const local = path.join(home, "local");
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      vi.spyOn(os, "homedir").mockReturnValue(home);

      const findings = collectSyncedFolderFindings({
        stateDir: synced === "state" ? icloud : local,
        configPath: path.join(synced === "config" ? icloud : local, "openclaw.json"),
      });

      if (synced === "neither") {
        expect(findings).toEqual([]);
      } else {
        expect(findings).toMatchObject([{ checkId: "fs.synced_dir", severity: "warn" }]);
      }
    },
  );
});
