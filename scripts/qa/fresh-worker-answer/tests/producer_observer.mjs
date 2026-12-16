// Off-Team compatibility fixture: observe the real producer without allowing a workload spawn.
import children from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { produceFreshWorkerAnswer } from "../run-scenario.ts";

const [repoRoot, artifactBase] = process.argv.slice(2);
const processes = [];
const connections = [];
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const original = children[name];
  children[name] = function (command, args, ...rest) {
    processes.push({ name, command, args: Array.isArray(args) ? args : [] });
    if (command === "git" && Array.isArray(args) && args.join(" ") === "rev-parse --verify HEAD") {
      return original.call(this, command, args, ...rest);
    }
    throw new Error("Unreleased child operation in producer compatibility case");
  };
}
const connect = net.createConnection;
net.createConnection = function (options, ...rest) {
  connections.push(options.path);
  if (typeof options.path !== "string" || options.path !== process.env.OPENCLAW_FWA_ONCE) {
    throw new Error("Unexpected producer connection");
  }
  return connect.call(this, options, ...rest);
};
syncBuiltinESMExports();
const code = await produceFreshWorkerAnswer({ repoRoot, artifactBase });
process.stdout.write(JSON.stringify({ code, pid: process.pid, processes, connections }) + "\n");
process.exitCode = code;
