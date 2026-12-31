import { spawnSync, type StdioOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  mkdtempSync,
  openSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { ANCHOR_PREFIX, withDependencyCacheLock } from "../../scripts/pr-lib/cache-lifetime.mjs";
import { copyTreeCloseOnExec } from "../helpers/close-on-exec-copy.js";
import { requireNodeTool } from "../helpers/node-toolchain.js";

export function delegatingGitFixture<TEnv extends NodeJS.ProcessEnv>(
  root: string,
  parentEnv: TEnv,
) {
  const selected = join(root, "policy git'launcher");
  const calls = join(root, "policy-git-calls");
  writeFileSync(
    selected,
    `#!/bin/sh
depth=\${PR_TEST_GIT_DEPTH:-0}
if [ "$depth" -ge 3 ]; then echo 'recursive selected Git' >&2; exit 86; fi
export PR_TEST_GIT_DEPTH=$((depth + 1))
printf '%s %s\\n' "\${PR_TEST_GIT_PHASE:-bootstrap}" "$*" >> "$PR_TEST_GIT_CALLS"
exec git "$@"
`,
    { mode: 0o755 },
  );
  return {
    selected,
    calls,
    env: {
      ...parentEnv,
      OPENCLAW_PR_GIT: selected,
      GIT_EXEC: selected,
      PR_TEST_GIT_CALLS: calls,
      PR_TEST_GIT_DEPTH: "0",
    },
  };
}

export function createIndependentPrFixtureEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...parentEnv };
  for (const key of Object.keys(env)) {
    if (key === "GIT_EXEC" || key.startsWith("OPENCLAW_PR_")) {
      delete env[key];
    }
  }
  return env;
}

export function copyPrWrapperSources(destination: string): string[] {
  const components = [
    "scripts/pr",
    "scripts/pr-lib",
    ...readFileSync("scripts/pr-lib/wrapper-components.txt", "utf8").trim().split("\n"),
  ];
  for (const component of components) {
    const target = join(destination, component);
    mkdirSync(dirname(target), { recursive: true });
    if (lstatSync(component).isFile()) {
      copyFileSync(component, target, constants.COPYFILE_FICLONE);
    } else {
      copyTreeCloseOnExec(component, target);
    }
  }
  return components;
}

export function copyPrRoutingWrapperSources(destination: string): string[] {
  const components = [
    "package.json",
    "packages/normalization-core/src/timeout-defaults.ts",
    "packages/normalization-core/src/number-coercion.ts",
    "packages/normalization-core/src/string-coerce.ts",
    "packages/normalization-core/src/record-coerce.ts",
    "scripts/lib/plain-gh.sh",
    "scripts/lib/plain-gh.mjs",
    "scripts/lib/direct-run.mjs",
    "scripts/lib/record-shared.mjs",
    "scripts/lib/managed-child-process.mts",
    "scripts/lib/managed-cleanup-handoff.mts",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/lib/vitest-resource-ownership.mts",
    "scripts/lib/windows-taskkill.mjs",
    "scripts/lib/local-check-runtime.mts",
  ];
  const sources = ["scripts/pr", "scripts/pr-lib", ...components];
  mkdirSync(join(destination, "scripts/lib"), { recursive: true });
  for (const component of sources) {
    cpSync(component, join(destination, component), { recursive: true });
  }
  writeFileSync(
    join(destination, "scripts/pr-lib/wrapper-components.txt"),
    `${components.join("\n")}\n`,
  );
  return sources;
}

export function linkPrWrapperDependencies(destination: string): void {
  const modulesDir = join(destination, "node_modules");
  mkdirSync(modulesDir, { recursive: true });
  for (const dependency of [
    "@openclaw/fs-safe",
    "@openclaw/proc-safe",
    "@openclaw/proxyline",
    "acorn",
    "chalk",
    "commander",
    "croner",
    "dotenv",
    "entities",
    "execa",
    "hosted-git-info",
    "iconv-lite",
    "import-meta-resolve",
    "ipaddr.js",
    "jiti",
    "json5",
    "kysely",
    "minimatch",
    "p-map",
    "partial-json",
    "semver",
    "string-width",
    "tsdown",
    "tslog",
    "tsx",
    "typebox",
    "typescript",
    "undici",
    "ws",
    "yaml",
    "zod",
  ]) {
    const linkedDependency = join(modulesDir, dependency);
    mkdirSync(dirname(linkedDependency), { recursive: true });
    if (lstatSync(linkedDependency, { throwIfNoEntry: false })) {
      continue;
    }
    symlinkSync(
      realpathSync(join("node_modules", dependency)),
      linkedDependency,
      process.platform === "win32" ? "junction" : "dir",
    );
  }
  for (const dependency of [
    "mdast-util-from-markdown",
    "mdast-util-gfm-table",
    "micromark",
    "micromark-extension-gfm-table",
  ]) {
    const linkedDependency = join(destination, "packages/markdown-core/node_modules", dependency);
    mkdirSync(dirname(linkedDependency), { recursive: true });
    if (!lstatSync(linkedDependency, { throwIfNoEntry: false })) {
      symlinkSync(
        realpathSync(join("packages/markdown-core/node_modules", dependency)),
        linkedDependency,
        process.platform === "win32" ? "junction" : "dir",
      );
    }
  }
}

export function anchoredStdio(
  fd: number | "ignore",
  stdin: "ignore" | "pipe" = "ignore",
): Exclude<StdioOptions, string> {
  return [stdin, "pipe", "pipe", ...Array<"ignore">(6).fill("ignore"), fd];
}

export function runWithPrAnchor(
  anchor: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; runtime?: string },
) {
  const { runtime = requireNodeTool("node"), ...spawnOptions } = options;
  const fd = openSync(anchor, "r");
  try {
    return spawnSync(runtime, args, {
      ...spawnOptions,
      encoding: "utf8",
      stdio: anchoredStdio(fd, options.input === undefined ? "ignore" : "pipe"),
    });
  } finally {
    closeSync(fd);
  }
}

export function createSettledPrCacheEntry(
  cache: string,
  key: string,
  runtime = requireNodeTool("node"),
) {
  withDependencyCacheLock(cache, () => {});
  const home = resolve(cache, "../../../..");
  const anchor = join(dirname(cache), `${ANCHOR_PREFIX}${process.pid}.${randomUUID()}`);
  mkdirSync(anchor, { mode: 0o700 });
  const stage = mkdtempSync(join(cache, `install-${process.pid}-`));
  const entry = join(cache, key);
  const source = pathToFileURL(resolve("scripts/pr-lib/cache-lifetime.mjs")).href;
  const result = runWithPrAnchor(
    anchor,
    [
      "--input-type=module",
      "-e",
      `
import { rmSync } from "node:fs";
import { claimCreatedAnchor, publishDependencyCache, retireAnchorDependencies, withDependencyCacheLock } from ${JSON.stringify(source)};
const anchor = claimCreatedAnchor(process.argv[1], process.ppid);
withDependencyCacheLock(process.argv[2], lock => publishDependencyCache(lock, process.argv[3], process.argv[4], anchor));
retireAnchorDependencies(anchor, () => rmSync(anchor.path, { recursive: true }));
`,
      anchor,
      cache,
      stage,
      entry,
    ],
    {
      env: { ...process.env, HOME: home },
      runtime,
    },
  );
  if (result.status !== 0) {
    throw new Error(result.stderr || "Fixture cache publication failed");
  }
  return entry;
}

export function prCacheEntries(cache: string) {
  return readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
}

export function readPrCacheState(entry: string) {
  const db = new DatabaseSync(join(dirname(entry), "lifetime.sqlite"), { readOnly: true });
  try {
    const key = basename(entry);
    const installation = db.prepare("SELECT settled FROM installations WHERE key = ?").get(key);
    const holds = db
      .prepare("SELECT anchor_path FROM holds WHERE entry_key = ? ORDER BY anchor_path")
      .all(key);
    return {
      registered: Boolean(installation),
      settled: installation?.settled === 1,
      anchors: holds.map((row) => String(row.anchor_path)),
    };
  } finally {
    db.close();
  }
}

export function prDirectoryIdentity(
  path: string,
  keys: ReadonlyArray<"dev" | "ino" | "uid" | "gid" | "mode"> = ["dev", "ino", "uid", "mode"],
) {
  const stat = lstatSync(path, { bigint: true });
  return Object.fromEntries(keys.map((key) => [key, String(stat[key])]));
}

export function readPrCacheRows(db: DatabaseSync) {
  const rows = (sql: string) => db.prepare(sql).all();
  return {
    owner: rows("SELECT * FROM owner ORDER BY id"),
    installations: rows("SELECT * FROM installations ORDER BY key"),
    holds: rows("SELECT * FROM holds ORDER BY entry_key, anchor_path, anchor_dev, anchor_ino"),
  };
}

export function sealPrDependencyPlan(
  home: string,
  bytes: string,
  confirmation = "--confirmed-no-running-tools",
) {
  const path = join(home, "release.json");
  writeFileSync(path, bytes);
  const seal = createHash("sha256").update(bytes).digest("hex");
  return [path, "--plan-sha256", seal, confirmation];
}
