import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { controlUiE2eBuiltModuleRequest } from "../ui/src/e2e/control-ui-built-module.test-support.ts";
import { createTempDirTracker } from "./helpers/temp-dir.ts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

it("reads source maps once per active preview and resolves the right chunks after a switch", () => {
  const dirs = createTempDirTracker();
  const reads = vi.mocked(readFileSync);
  try {
    const preview = (name: string) => {
      const root = dirs.make("ui-preview-");
      fs.mkdirSync(path.join(root, "assets"));
      fs.writeFileSync(
        path.join(root, "assets", `${name}.js.map`),
        JSON.stringify({ sources: ["../ui/a.ts", "..\\ui\\b.ts"] }),
      );
      return root;
    };
    const a = preview("first");
    const b = preview("second");
    const resolve = (root: string, source: string, chunk: string) => {
      expect(`/assets/${chunk}.js`).toMatch(controlUiE2eBuiltModuleRequest(source, root));
    };
    resolve(a, "ui/a.ts", "first");
    resolve(a, "ui/b.ts", "first");
    resolve(b, "ui/a.ts", "second");
    resolve(a, "ui/a.ts", "first");
    expect(
      reads.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith(".js.map")),
    ).toEqual([
      path.join(a, "assets", "first.js.map"),
      path.join(b, "assets", "second.js.map"),
      path.join(a, "assets", "first.js.map"),
    ]);
  } finally {
    dirs.cleanup();
  }
});
