import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findMessagingTmpdirCallLines,
  main,
} from "../../scripts/check-no-random-messaging-tmp.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import * as repoRoot from "../../scripts/lib/repo-root.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());

describe("check-no-random-messaging-tmp", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let previousExitCode: typeof process.exitCode;
  beforeEach(() => {
    previousExitCode = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  it("allows plugin test support while rejecting runtime tmpdir calls through the guard", async () => {
    const root = tempDirs.make("openclaw-messaging-tmp-guard-");
    vi.spyOn(repoRoot, "resolveRepoRoot").mockReturnValue(root);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const writeSource = (
      relativePath: string,
      source = 'import os from "node:os";\nconst dir = os.tmpdir();\n',
    ) => {
      const filePath = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, source);
    };

    writeSource("extensions/browser/src/browser/extension-install.test-support.ts");
    await main();
    expect(process.exitCode).toBe(previousExitCode);
    expect(errorLog).not.toHaveBeenCalled();

    const runtimeSources = {
      "src/channels/runtime.ts": 'import os from "node:os";\nconst dir = os.tmpdir();\n',
      "src/media/runtime.ts": 'import * as host from "os";\nconst dir = host.tmpdir();\n',
      "extensions/browser/runtime-api.ts":
        'import { tmpdir as host } from "node:os";\nconst dir = (host)();\n',
      "extensions/browser/src/browser/runtime.ts":
        'import { tm\\u0070dir as host } from "node:os";\nconst dir = host();\n',
      "extensions/browser/src/browser/string-runtime.ts":
        'import { "tm\\x70dir" as host } from "node:os";\nconst dir = host();\n',
    };
    for (const [file, source] of Object.entries(runtimeSources)) {
      writeSource(file, source);
    }
    writeSource("src/media/unrelated.ts", 'export const media = "ordinary";\n');
    await main();
    expect(process.exitCode).toBe(1);
    expect(errorLog).toHaveBeenCalledTimes(7);
    expect(errorLog).toHaveBeenNthCalledWith(
      1,
      "Found os.tmpdir()/tmpdir() usage in messaging/channel runtime sources:",
    );
    expect(new Set(errorLog.mock.calls.slice(1, -1).map(([message]) => message))).toEqual(
      new Set(Object.keys(runtimeSources).map((relativePath) => `- ${relativePath}:2`)),
    );
    expect(errorLog).toHaveBeenLastCalledWith(
      "Use resolvePreferredOpenClawTmpDir() or plugin-sdk temp helpers instead of host tmp defaults.",
    );
  });

  it("finds tmpdir named import calls from node:os", () => {
    const source = `
      import { tmpdir } from "node:os";
      const dir = tmpdir();
    `;
    expect(
      findMessagingTmpdirCallLines(source, "file.ts", parser.parseSourceFile("file.ts", source)),
    ).toEqual([3]);
  });

  it("finds tmpdir calls imported from os", () => {
    const source = `
      import os from "os";
      const dir = os.tmpdir();
    `;
    expect(
      findMessagingTmpdirCallLines(source, "file.ts", parser.parseSourceFile("file.ts", source)),
    ).toEqual([3]);
  });

  it("ignores tmpdir symbols that are not imported from node:os", () => {
    const source = `
      const tmpdir = () => "/tmp";
      const dir = tmpdir();
    `;
    expect(
      findMessagingTmpdirCallLines(source, "file.ts", parser.parseSourceFile("file.ts", source)),
    ).toStrictEqual([]);
  });
});
