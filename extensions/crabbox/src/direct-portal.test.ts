import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const script = fileURLToPath(
  new URL("../skills/crabbox-apps/scripts/direct-portal.mjs", import.meta.url),
);

it.skipIf(process.platform === "win32")(
  "serves past idle expiry but reaps the bridge at the original total limit",
  async () => {
    const dir = dirs.make("crabbox-portal-");
    const id = "cbx_000000000abc";
    await writeFile(
      path.join(dir, "crabbox"),
      `#!/usr/bin/env node
const id = "${id}", provider = "aws", owner = "test", org = "test";
const print = (row) => console.log(JSON.stringify(row));
switch (process.argv[2]) {
  case "claims": print({claims:[{leaseId:id,provider,repoRoot:process.cwd()}]}); break;
  case "whoami": print({owner,org}); break;
  case "list": print([{id,provider,owner,org,desktop:true,state:"active",createdAt:new Date(Date.now()-5000).toISOString(),ttlSeconds:100,leasePolicy:{maxTTLSeconds:8},expiresAt:new Date(Date.now()+100).toISOString()}]); break;
  case "webvnc": setTimeout(() => console.log("active after idle expiry"), 300); setTimeout(() => process.exit(77), 6000); break;
  default: process.exit(2);
}
`,
      { mode: 0o700 },
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", script, "aws", id],
      {
        env: {
          ...process.env,
          PATH: dir + path.delimiter + process.env.PATH,
          HOME: dir,
          OPENCLAW_STATE_DIR: dir,
        },
        timeout: 20_000,
      },
    );
    expect(stdout).toContain("active after idle expiry");
    expect(stdout).toContain("total lease lifetime elapsed");
  },
  25_000,
);
