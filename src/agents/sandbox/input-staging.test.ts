import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import * as globals from "../../globals.js";
import * as safeFs from "../../infra/fs-safe.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { createSandboxInputStager } from "./input-staging.js";

const roots: string[] = [];
const content = "first line\nsecond line\n";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function observeStage(root: string) {
  const bridge = createHostSandboxFsBridge(root);
  const resolvePath = bridge.resolvePath.bind(bridge);
  let directory: string | undefined;
  bridge.resolvePath = (params) => {
    const target = resolvePath(params);
    directory = path.dirname(expectDefined(target.hostPath, "staged host path"));
    return target;
  };
  const stage = createSandboxInputStager({ root, bridge, assertCurrent() {} });
  return { bridge, stage, getDirectory: () => directory };
}

it("preserves cancellation when private input cleanup fails", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-input-staging-"));
  roots.push(root);
  const cancellation = new DOMException("Fixture cancelled", "AbortError");
  const controller = new AbortController();
  const remove = vi.fn(async () => {
    throw new Error("fixture cleanup denied");
  });
  const realRoot = safeFs.root;
  vi.spyOn(safeFs, "root").mockImplementation(async (...args) => {
    const handle = await realRoot(...args);
    handle.remove = remove;
    return handle;
  });
  const logged = vi.spyOn(globals, "logVerbose").mockImplementation(() => {});
  const { stage, getDirectory } = observeStage(root);
  await expect(
    stage({
      prefix: "fixture",
      content,
      signal: controller.signal,
      assertCurrent() {
        const directory = getDirectory();
        const file = directory && path.join(directory, "fixture.log");
        if (file && fsSync.existsSync(file) && fsSync.readFileSync(file, "utf8") === content) {
          controller.abort(cancellation);
        }
        controller.signal.throwIfAborted();
      },
    }),
  ).rejects.toBe(cancellation);
  expect(remove).toHaveBeenCalledOnce();
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("fixture cleanup denied"));
});

it.each(["marker", "content"])("cleans private input cancelled after writing %s", async (point) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-input-staging-"));
  roots.push(root);
  const { bridge, stage, getDirectory } = observeStage(root);
  const controller = new AbortController();
  const assertCurrent = () => {
    const directory = getDirectory();
    if (directory) {
      const file = path.join(directory, point === "marker" ? ".gitignore" : "fixture.log");
      if (
        fsSync.existsSync(file) &&
        (point === "marker" || fsSync.readFileSync(file, "utf8") === content)
      ) {
        controller.abort(new DOMException("Fixture cancelled", "AbortError"));
      }
    }
    controller.signal.throwIfAborted();
  };
  await expect(
    stage({ prefix: "fixture", content, signal: controller.signal, assertCurrent }),
  ).rejects.toMatchObject({ name: "AbortError" });
  await expect(fs.stat(expectDefined(getDirectory(), "staging directory"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const next = await stage({ prefix: "fixture", content, assertCurrent() {} });
  expect(await bridge.readFile({ filePath: next })).toEqual(Buffer.from(content));
});
