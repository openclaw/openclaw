import { existsSync, rmSync } from "node:fs";
import { Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const gate = process.env.OPENCLAW_QA_MCP_STARTUP_GATE;
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
if (gate && port) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    if (event !== "listening" || this.address()?.port !== port) {
      return emit.call(this, event, ...args);
    }
    Server.prototype.emit = emit;
    rmSync(gate, { force: true });
    void (async () => {
      const deadline = Date.now() + 30_000;
      while (!existsSync(gate)) {
        if (Date.now() >= deadline) {
          throw new Error("timed out waiting for the QA MCP startup refusal");
        }
        await sleep(25);
      }
      emit.call(this, event, ...args);
    })();
    return true;
  };
}
