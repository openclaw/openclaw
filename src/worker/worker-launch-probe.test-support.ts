// Shared generated entry for both revisions in the launch benchmark.
export function buildWorkerLaunchProbe(profile = false) {
  return `import { writeFileSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { Session } from "node:inspector";
import path from "node:path";
writeFileSync(path.join(process.env.TMPDIR, "worker-launch-entry"), String(performance.timeOrigin + performance.now()));
const session = new Session();
session.connect();
let fileOpens = 0;
session.on("NodeTracing.dataCollected", ({ params }) => {
  fileOpens += params.value.filter(event => /^(fs\\.sync\\.)?open$/.test(event.name) && /^(b|B)$/.test(event.ph)).length;
});
await new Promise((resolve, reject) => session.post("NodeTracing.start", {
  traceConfig: { includedCategories: ["node.fs.sync", "node.fs.async"] },
}, error => error ? reject(error) : resolve()));
const profile = ${profile};
if (profile) {
  await new Promise((resolve, reject) => session.post("Profiler.enable", error => error ? reject(error) : resolve()));
  await new Promise((resolve, reject) => session.post("Profiler.start", error => error ? reject(error) : resolve()));
}
let stopped;
const stopTracing = () => stopped ??= new Promise((resolve, reject) => {
  session.post("NodeTracing.stop", error => {
    if (error) { reject(error); return; }
    const finish = () => {
      writeFileSync(path.join(process.env.TMPDIR, "worker-launch-file-opens"), String(fileOpens));
      session.disconnect();
      resolve();
    };
    if (profile) session.post("Profiler.stop", (error, result) => {
      if (error) { reject(error); return; }
      writeFileSync(path.join(process.env.TMPDIR, "worker-launch.cpuprofile"), JSON.stringify(result.profile));
      finish();
    });
    else finish();
  });
});
// Join the delivered trace batch before the supervisor can kill the completed child.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
  if (String(args[0]).startsWith('{"type":"result",')) {
    void stopTracing().then(() => write(...args));
    return true;
  }
  return write(...args);
};
let connected = false;
channel("net.client.socket").subscribe(({ socket }) => socket.once("connect", () => {
  if (connected || !socket.remoteAddress) return;
  connected = true;
  writeFileSync(path.join(process.env.TMPDIR, "worker-launch-connect"), String(performance.timeOrigin + performance.now()));
}));
await import("./worker-measured.mjs");
await stopTracing();
`;
}
