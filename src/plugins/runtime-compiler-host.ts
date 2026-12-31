import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import * as esbuild from "esbuild";

const children = new Map<ChildProcess, Promise<unknown[]>>();
channel("child_process").subscribe((message) => {
  if (
    message &&
    typeof message === "object" &&
    "process" in message &&
    message.process instanceof ChildProcess
  ) {
    const child = message.process;
    const closed = once(child, "close");
    void closed.catch(() => {});
    children.set(child, closed);
  }
});

function onDisconnect() {
  void stop();
}

async function stop() {
  process.off("disconnect", onDisconnect);
  for (const child of children.keys()) {
    child.ref();
  }
  await esbuild.stop();
  await Promise.all(children.values());
  if (process.connected) {
    process.disconnect?.();
  }
}

async function handleMessage(source: unknown) {
  if (source === false) {
    return stop();
  }
  let imports: esbuild.Metafile["outputs"][string]["imports"] = [];
  if (typeof source === "string") {
    try {
      const result = await esbuild.build({
        stdin: { contents: source, loader: "js" },
        format: "esm",
        treeShaking: false,
        write: false,
        metafile: true,
        logLevel: "silent",
      });
      imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports);
    } catch {}
  }
  if (process.connected) {
    process.send?.(imports);
  }
}

process.once("disconnect", onDisconnect);
process.on("message", (source) => {
  void handleMessage(source);
});
