import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "@lydell/node-pty";

const cwd = process.env.ROOT;
const log = path.join(cwd, "log");
const terminal = spawn(
  "/bin/sh",
  [
    "-c",
    'set -eu; if [ "$FAIL" != blocked-stderr ]; then exec 2>"$ROOT/err"; fi; /usr/bin/stty ixon -ixany -echo; echo ready; read answer; exec "$@"',
    "sh",
    ...process.argv.slice(2),
  ],
  { cwd, env: process.env },
);

let output = "";
let paused = false;
const data = terminal.onData((chunk) => {
  output += chunk;
  if (!paused && output.includes("ready")) {
    paused = true;
    terminal.write("\x13\n");
  }
});
const interrupt = setInterval(() => {
  if (existsSync(log) && readFileSync(log, "utf8").includes("inspect ")) {
    clearInterval(interrupt);
    if (process.env.FAIL === "hangup") {
      terminal.destroy();
    } else {
      terminal.kill("SIGINT");
    }
  }
}, 50);
const deadline = setTimeout(() => terminal.kill("SIGKILL"), 8000);
const result = await new Promise((resolve) => {
  terminal.onExit(resolve);
});
clearTimeout(deadline);
clearInterval(interrupt);
data.dispose();
console.log(JSON.stringify({ ...result, output: output.trim() }));
