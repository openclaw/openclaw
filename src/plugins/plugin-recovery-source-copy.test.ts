import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { copyPluginRecoveryFiles } from "./plugin-recovery-source-copy.js";
import { hashPluginSourceFile, pluginSourceStatIdentity } from "./plugin-source-file.js";
import type { PluginCapturedSourceFact } from "./plugin-source-verification.js";

const temp = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));

it("recreates a directory link outside the plugin as a junction", () => {
  const root = temp.make("plugin-recovery-copy-");
  const host = path.join(root, "host");
  const boundary = path.join(root, "plugin");
  fs.mkdirSync(host);
  fs.mkdirSync(path.join(boundary, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(host, "index.js"), "export {};\n");
  fs.symlinkSync(host, path.join(boundary, "node_modules/openclaw"), "junction");
  const symlink = vi.spyOn(fs, "symlinkSync");
  const destination = path.join(root, "copy");

  const steps = copyPluginRecoveryFiles(
    { rootDir: boundary, boundaryRoot: boundary, measureBytes: false },
    destination,
  );
  for (let step = steps.next(); !step.done; step = steps.next()) {
    fs.cpSync(...step.value);
  }

  const link = path.join(destination, "node_modules/openclaw");
  expect(symlink).toHaveBeenCalledWith(host, link, "junction");
  expect(fs.realpathSync(link)).toBe(fs.realpathSync(host));
});

it.runIf(process.platform !== "win32")(
  "admits only handoff copies whose bytes still match the recorded hash",
  async () => {
    const root = fs.realpathSync(temp.make("plugin-recovery-copy-verify-"));
    const boundary = path.join(root, "plugin");
    fs.mkdirSync(boundary);
    const facts = new Map<string, PluginCapturedSourceFact>();
    for (const name of ["kept.js", "replaced.js"]) {
      fs.writeFileSync(path.join(boundary, name), "original");
      facts.set(name, hashPluginSourceFile(path.join(boundary, name), boundary));
    }
    const destination = path.join(root, "copy");
    const steps = copyPluginRecoveryFiles(
      { rootDir: boundary, boundaryRoot: boundary, files: facts, measureBytes: false },
      destination,
    );
    let step = steps.next();
    while (!step.done) {
      expect(step.value[2]?.preserveTimestamps).toBeFalsy();
      await fs.promises.cp(...step.value);
      // Both timestamps qualify. Only the content check can reject the same-size edit.
      fs.writeFileSync(path.join(destination, "replaced.js"), "replaced");
      for (const name of facts.keys()) {
        fs.utimesSync(path.join(destination, name), 1000, 1000);
      }
      step = steps.next();
    }
    expect([...step.value.capturedIdentities.keys()]).toEqual(["kept.js"]);
    // The broker reports every verification read, including the rejected copy's.
    expect(step.value.hashReadBytes).toBe("original".length * 2);
    expect(step.value.capturedIdentities.get("kept.js")).toBe(
      pluginSourceStatIdentity(fs.lstatSync(path.join(destination, "kept.js"), { bigint: true })),
    );
  },
);

it.runIf(process.platform === "linux")(
  "leaves a multiply linked handoff to the receipt without touching its timestamps",
  async () => {
    const root = fs.realpathSync(temp.make("plugin-recovery-copy-links-"));
    const boundary = path.join(root, "plugin");
    fs.mkdirSync(boundary);
    const source = path.join(boundary, "index.js");
    fs.writeFileSync(source, "original");
    const files = new Map([["index.js", hashPluginSourceFile(source, boundary)]]);
    const destination = path.join(root, "copy");
    const target = path.join(destination, "index.js");
    const steps = copyPluginRecoveryFiles(
      { rootDir: boundary, boundaryRoot: boundary, files, measureBytes: false },
      destination,
    );
    let step = steps.next();
    while (!step.done) {
      await fs.promises.cp(...step.value);
      fs.utimesSync(target, 1000, 1000);
      fs.linkSync(target, path.join(root, "other.js"));
      step = steps.next();
    }
    expect(step.value.capturedIdentities.size).toBe(0);
    expect(step.value.hashReadBytes).toBe(0);
    expect(fs.statSync(target).mtimeMs).toBe(1000000);
  },
);
