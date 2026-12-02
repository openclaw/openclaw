import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getFreePort } from "../test-utils/ports.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

it("reports a newer shared-state schema through the real Gateway CLI without changing it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gateway-schema-process-"));
  try {
    const stateDir = path.join(root, "state");
    const databasePath = resolveOpenClawStateSqlitePath({
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_STATE_DIR: stateDir,
    });
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    {
      using database = new DatabaseSync(databasePath);
      database.exec("PRAGMA user_version = 999");
    }
    const before = await fs.readFile(databasePath);
    const fixture = createCliProcessFixture(root, {
      APPDATA: path.join(root, "appdata"),
      LOCALAPPDATA: path.join(root, "localappdata"),
      OPENCLAW_HOME: root,
      NODE_DISABLE_COMPILE_CACHE: "1",
    });
    await fixture.writeConfig({ gateway: { mode: "local", auth: { mode: "none" } } });
    const result = await fixture.run([
      "gateway",
      "run",
      "--json",
      "--port",
      String(await getFreePort()),
    ]);
    expect(result, result.stderr).toMatchObject({ code: 78, signal: null });
    const receipt = JSON.parse(result.stdout);
    expect(receipt).toMatchObject({
      ok: false,
      error: {
        type: "cli_error",
        code: "gateway.maintenance_required",
        kind: "newer-schema",
        maintenance: {
          version: 1,
          direction: "newer",
          stores: [{ kind: "state", foundVersion: 999, supportedVersion: 42 }],
          action: "upgrade",
        },
      },
    });
    expect(JSON.stringify(receipt.error.maintenance)).not.toContain(root);
    expect(result.stderr).toContain("999");
    expect(await fs.readFile(databasePath)).toEqual(before);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
