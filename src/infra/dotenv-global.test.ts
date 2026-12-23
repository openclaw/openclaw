import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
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

it.each([
  ["utf8", "utf8", "utf8"],
  ["utf16le", "utf16le", "utf16le"],
  ["utf16le", "utf8", "utf8"],
  ["utf8", "utf16le", "utf8"],
  ["utf16le", "utf8", "utf16le"],
] as const)("reads a .env file with %s, %s, then %s lines", (...encodings) => {
  const lines = ["API_KEY=sécret\r\n", 'GREETING="Hello\r\n東京"\r\n', "CITY=上海"];
  const byteOrderMark = encodings[0] === "utf16le" ? [0xff, 0xfe] : [];
  const contents = Buffer.concat([
    Buffer.from(byteOrderMark),
    ...lines.map((line, index) => Buffer.from(line, encodings[index])),
  ]);
  expect(readDotEnvFile({ filePath: tmpFile(".env", contents) })?.entries).toEqual([
    { key: "API_KEY", value: "sécret" },
    { key: "GREETING", value: "Hello\n東京" },
    { key: "CITY", value: "上海" },
  ]);
});

it("keeps UTF-8 lines added to a UTF-16 .env file without a final newline", () => {
  const contents = Buffer.concat([
    Buffer.from("\uFEFFREGION=eu", "utf16le"),
    Buffer.from("\nAPI_KEY=secret\n"),
  ]);
  expect(readDotEnvFile({ filePath: tmpFile(".env", contents) })?.entries).toEqual([
    { key: "REGION", value: "eu" },
    { key: "API_KEY", value: "secret" },
  ]);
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
