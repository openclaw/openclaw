import { appendFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  loadGlobalRuntimeDotEnvFilesAsyncCore,
  loadGlobalRuntimeDotEnvFilesCore,
  readDotEnvFileCore as readDotEnvFile,
} from "./dotenv-global-core.js";
import { fsSafeEnvInput } from "./fs-safe-env.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const tmpDir = () => tempDirs.make("openclaw-dotenv-global-");

function tmpFile(name: string, contents: string | Buffer): string {
  const p = join(tmpDir(), name);
  writeFileSync(p, contents, "utf8");
  return p;
}

it.each(["direct", "symlink"])("reads a %s .env file", (kind) => {
  const realPath = tmpFile("real.env", "API_KEY=secret\nOTHER_KEY=value\n");
  const filePath = kind === "direct" ? realPath : join(tmpDir(), ".env");
  if (kind === "symlink") {
    symlinkSync(realPath, filePath);
  }
  expect(readDotEnvFile({ filePath })?.entries).toEqual(
    expect.arrayContaining([
      { key: "API_KEY", value: "secret" },
      { key: "OTHER_KEY", value: "value" },
    ]),
  );
});

it("returns null for a missing file", () => {
  expect(readDotEnvFile({ filePath: join(tmpDir(), "missing.env") })).toBeNull();
});

it("skips an oversized .env file", () => {
  const large = Buffer.alloc(2 * 1024 * 1024, "x");
  large.write("KEY=value\n", 0, "utf8");
  expect(readDotEnvFile({ filePath: tmpFile("large.env", large) })).toBeNull();
});

it.each([
  { name: "sync", load: loadGlobalRuntimeDotEnvFilesCore },
  { name: "async", load: loadGlobalRuntimeDotEnvFilesAsyncCore },
])("reports UTF-16 text in a .env file once for $name dotenv loads", async ({ load }) => {
  const stateEnvPath = tmpFile("runtime.env", "API_KEY=secret\r\n");
  const HOME = tmpDir();
  const report = vi.fn();
  const loadAndReport = async () => {
    const env: NodeJS.ProcessEnv = { HOME };
    await load({ env, stateEnvPath, onWarning: (message) => report(message, env.API_KEY) });
  };
  await loadAndReport();
  expect(report).not.toHaveBeenCalled();
  appendFileSync(stateEnvPath, "OTHER_KEY=value\r\n", "utf16le");
  await load({ env: { HOME }, stateEnvPath });
  await loadAndReport();
  await loadAndReport();
  expect(report.mock.calls).toEqual([
    [expect.stringMatching(/runtime\.env contains UTF-16 text.* UTF-8 file/), "secret"],
  ]);
});

it.each([
  { name: "sync", load: loadGlobalRuntimeDotEnvFilesCore },
  { name: "async", load: loadGlobalRuntimeDotEnvFilesAsyncCore },
])(
  "maps legacy modes from $name dotenv loads without blocking a later native setting",
  async ({ load }) => {
    const home = tmpDir();
    const stateEnvPath = join(home, "runtime.env");
    const env: NodeJS.ProcessEnv = { HOME: home, OPENCLAW_STATE_DIR: home };
    const apply = (contents: string) => {
      writeFileSync(stateEnvPath, contents);
      return load({ env, stateEnvPath });
    };
    const initial = await apply("FS_SAFE_PYTHON_MODE=require\n");
    expect(env.OPENCLAW_FS_SAFE_NATIVE_MODE).toBe("require");
    expect(initial.stateEnvAppliedKeys).toEqual(["FS_SAFE_PYTHON_MODE"]);
    expect(fsSafeEnvInput(env).OPENCLAW_FS_SAFE_NATIVE_MODE).toBeUndefined();
    await apply("OPENCLAW_FS_SAFE_NATIVE_MODE=off\n");
    expect(env.OPENCLAW_FS_SAFE_NATIVE_MODE).toBe("off");
    expect(fsSafeEnvInput(env).OPENCLAW_FS_SAFE_NATIVE_MODE).toBe("off");
  },
);
