import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { copyPluginRecoveryFiles } from "./plugin-recovery-source-copy.js";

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
