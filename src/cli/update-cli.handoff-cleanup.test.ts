import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { MANAGED_SERVICE_UPDATE_HANDOFF_TEMP_PREFIX } from "../infra/update-managed-service-handoff-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { prepareMutableUpdateRuntime } from "./update-cli/update-command-run.js";

vi.mock(import("../daemon/launchd.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  disableCurrentOpenClawUpdateLaunchdJob: vi.fn(async () => undefined),
}));
vi.mock(import("../state/openclaw-state-ownership.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  assertOpenClawStateWriteAllowedAtPath: vi.fn(async () => undefined),
}));
vi.mock(import("../plugins/installed-plugin-index-records.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadInstalledPluginIndexInstallRecords: vi.fn(async () => ({})),
}));

it("preserves another handoff's aged directory when preparing a mutable update", async () => {
  const dirs = createTempDirTracker();
  try {
    const tmpDir = dirs.make("openclaw-update-handoff-cleanup-");
    const preparing = path.join(tmpDir, `${MANAGED_SERVICE_UPDATE_HANDOFF_TEMP_PREFIX}preparing`);
    await fs.mkdir(preparing);
    const old = new Date(Date.now() - 25 * 60 * 60_000);
    await fs.utimes(preparing, old, old);

    await withEnvAsync({ TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir }, () =>
      prepareMutableUpdateRuntime(undefined, { assertCurrent() {} }),
    );

    await expect(fs.readdir(preparing)).resolves.toEqual([]);
  } finally {
    dirs.cleanup();
  }
});
