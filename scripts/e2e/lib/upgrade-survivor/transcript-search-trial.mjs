// Hold only the candidate's healthy IPC, not its listener. Once the controller
// has searched and written its witness, exit 78 so the real resident rolls back.
import fs from "node:fs";
import path from "node:path";
import { readJson } from "../fixtures/common.mjs";

const send = process.send;
if (send && process.env.OPENCLAW_LAUNCHER_IPC === "1") {
  process.send = function (message, ...rest) {
    if (message?.type === "openclaw.ready") {
      const trial = readJson(
        path.join(process.env.OPENCLAW_STATE_DIR, "git-install/releases/.trial"),
      );
      if (trial.phase === "trial" && trial.buildId && trial.buildId === message.buildId) {
        const trigger = path.join(
          process.env.OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT,
          "fail-search-trial",
        );
        fs.watchFile(trigger, { interval: 100 }, (stat) => {
          if (stat.isFile()) process.exit(78);
        });
        if (fs.existsSync(trigger)) process.exit(78);
        return true;
      }
    }
    return send.call(this, message, ...rest);
  };
}
