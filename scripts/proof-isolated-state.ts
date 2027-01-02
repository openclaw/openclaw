import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.OPENCLAW_STATE_DIR?.trim()) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-proof-state-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
}
