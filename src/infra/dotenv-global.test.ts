import { symlinkSync, writeFileSync } from "node:fs";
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

const utf16 = (text: string) => Buffer.from(text, "utf16le");

function loadGlobalEnv(...contents: Buffer[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const stateEnvPath = tmpFile("mixed.env", Buffer.concat(contents));
  loadGlobalRuntimeDotEnvFilesCore({ env, stateEnvPath });
  return env;
}

it.each([
  ["utf8", "utf8", "utf8"],
  ["utf16le", "utf16le", "utf16le"],
  ["utf16le", "utf8", "utf8"],
  ["utf8", "utf16le", "utf8"],
  ["utf16le", "utf8", "utf16le"],
] as const)("loads a global .env with %s, %s, then %s lines", (...encodings) => {
  const lines = ["API_KEY=sécret\r\n", 'GREETING="Hello\r\n上海"\r\n', 'HOTEL="上海丽晶"'];
  const byteOrderMark = Buffer.from(encodings[0] === "utf16le" ? [0xff, 0xfe] : []);
  expect(
    loadGlobalEnv(
      byteOrderMark,
      ...lines.map((line, index) => Buffer.from(line, encodings[index])),
    ),
  ).toMatchObject({ API_KEY: "sécret", GREETING: "Hello\n上海", HOTEL: "上海丽晶" });
});

it.each([
  {
    name: "UTF-8 after an unfinished UTF-16 line",
    contents: [utf16("\uFEFFREGION=eu"), Buffer.from("\nAPI_KEY=secret")],
    expected: { REGION: "eu", API_KEY: "secret" },
  },
  {
    name: "UTF-8 after a letter with a newline byte",
    contents: [utf16("NAME=ਕ"), Buffer.from("\n\n# Keys\nAPI_KEY=secret\n"), utf16("TEAM=ops")],
    expected: { NAME: "ਕ", API_KEY: "secret", TEAM: "ops" },
  },
  {
    name: "a UTF-8 blank line between UTF-16 lines",
    contents: [utf16("REGION=eu\r\n"), Buffer.from("\r\n"), utf16("TEAM=ops\r\n")],
    expected: { REGION: "eu", TEAM: "ops" },
  },
  {
    name: "UTF-16BE, which is not read",
    contents: [utf16("\uFEFFREGION=eu\r\nTEAM=ops\r\n").swap16()],
    expected: {},
  },
])("loads a global .env with $name", ({ contents, expected }) => {
  expect(loadGlobalEnv(...contents)).toEqual(expected);
});

it("fills only unset variables from UTF-16 lines", () => {
  const keys = ["SHELL_KEY", "SERVICE_KEY", "SAME_KEY", "FILE_KEY", "FALLBACK_KEY", "NEW_KEY"];
  const settings = ["OPENCLAW_CONFIG_PATH", "HOME"];
  const contents = Buffer.concat([
    Buffer.from("FILE_KEY=kept\n"),
    utf16([...keys, ...settings].map((key) => `${key}=utf16\r\n`).join("")),
  ]);
  const env: NodeJS.ProcessEnv = { SHELL_KEY: "kept", SERVICE_KEY: "kept", SAME_KEY: "utf16" };
  const onWarning = vi.fn();
  const options = {
    env,
    stateEnvPath: tmpFile("mixed.env", contents),
    additionalEnvPaths: [tmpFile("fallback.env", "FALLBACK_KEY=kept\n")],
    overrideKeys: ["SERVICE_KEY", "SAME_KEY"],
    onWarning,
  };
  const loaded = loadGlobalRuntimeDotEnvFilesCore(options);
  loadGlobalRuntimeDotEnvFilesCore(options);
  expect(env).toEqual({
    SHELL_KEY: "kept",
    SERVICE_KEY: "kept",
    SAME_KEY: "utf16",
    FILE_KEY: "kept",
    FALLBACK_KEY: "kept",
    NEW_KEY: "utf16",
  });
  expect(new Set(loaded.dotenvPresentKeys)).toEqual(new Set([...keys, ...settings]));
  expect(loaded.stateEnvAppliedKeys).toEqual(["FILE_KEY", "NEW_KEY", "FALLBACK_KEY"]);
  const ignored = ["FILE_KEY", "SERVICE_KEY", "FALLBACK_KEY", ...settings];
  expect(onWarning.mock.calls.map(([message]) => message.split(" ")[1])).toEqual(ignored);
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
