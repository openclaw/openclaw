import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  classifyChromiumBrowserPath,
  isTransientSqliteBackupPath,
  isVolatileBackupPath,
} from "./backup-volatile-filter.js";

const stateDir = "/opt/openclaw/state";
const plan = { stateDirs: [stateDir] };
const browserRoot = `${stateDir}/browser/openclaw/user-data`;
const expectVolatile = (relative: string, expected: boolean, root = stateDir) =>
  expect(isVolatileBackupPath(`${root}/${relative}`, { stateDirs: [root] })).toBe(expected);
const classifyCache = (
  p: string,
  extraArgs?: readonly string[],
): { root: string | null; prunable: boolean } => {
  const match = classifyChromiumBrowserPath(p, {
    stateDirs: [stateDir],
    ...(extraArgs ? { chromiumExtraArgs: extraArgs } : {}),
  });
  return {
    root: match.kind === "cache" ? match.root : null,
    prunable: match.kind === "cache" && match.prunable,
  };
};

it.each([
  [`${browserRoot}/Default/Cache`, `${browserRoot}/Default/Cache`, true],
  [`${browserRoot}/Default/Cache/project/notes.txt`, `${browserRoot}/Default/Cache`, true],
  [`${browserRoot}/Default/Code Cache/js/abc.123`, `${browserRoot}/Default/Code Cache`, true],
  // Only the managed-profile position counts; a cache-shaped profile root, a
  // process-wide shader cache, and a deeper cache-named directory are all archived.
  [`${browserRoot}/Cache/Bookmarks`, null, false],
  [`${browserRoot}/ShaderCache/cache.dat`, null, false],
  [`${browserRoot}/Default/Extensions/abc/Cache/file`, null, false],
  [`${browserRoot}/Default/Bookmarks`, null, false],
  [`${stateDir}/agents/main/notes.txt`, null, false],
])("classifies %s as a prunable Chromium cache path=%s", (p, expectedRoot, expected) => {
  expect(classifyCache(p)).toEqual({ root: expectedRoot, prunable: expected });
});

it.each([
  // A forwarded `user-data-dir` puts the data root under operator control, and the launch
  // arguments describe the next start rather than what already sits on disk. Chromium
  // accepts either hyphen count, an inline or a following value, and trims each argument,
  // so the filter cannot pin the effective root closely enough to call any position a
  // cache — every position in that profile stays archived.
  [`--user-data-dir=${browserRoot}/Default/Cache`, `${browserRoot}/Default/Cache`],
  [
    `--user-data-dir=${browserRoot}/Default/Cache/profile-data`,
    `${browserRoot}/Default/Cache/profile-data/Default/Bookmarks`,
  ],
  [`-user-data-dir=${browserRoot}/Default/Cache`, `${browserRoot}/Default/Cache`],
  [
    `-user-data-dir=${browserRoot}/Default/Cache/profile-data`,
    `${browserRoot}/Default/Cache/profile-data/Default/Bookmarks`,
  ],
  ["-user-data-dir", `${browserRoot}/Default/Cache`],
  [`-user-data-dir ${browserRoot}/Default/Cache/profile-data`, `${browserRoot}/Default/Cache`],
  ["--user-data-dir", `${browserRoot}/Default/Cache`],
  ["--user-data-dir=relative-profile", `${browserRoot}/Default/Cache`],
  // Whitespace and an explicit default root still say the root is operator-controlled.
  [`  --user-data-dir=${browserRoot}  `, `${browserRoot}/Default/Cache/file`],
  [`--user-data-dir=${browserRoot}`, `${browserRoot}/Default/Code Cache/js/abc.123`],
  // A redirect aimed elsewhere is no better evidence: the profile may predate the switch.
  ["--user-data-dir=/srv/chrome-profile", `${browserRoot}/Default/Cache/file`],
  ["-user-data-dir=/srv/chrome-profile", `${browserRoot}/Default/GPUCache/file_0`],
])("keeps the cache position archived for extraArgs %s", (arg, p) => {
  const extraArgs = arg.includes(" ") ? arg.split(" ").filter(Boolean) : [arg];
  const expectedRoot = p.startsWith(`${browserRoot}/Default/Code Cache`)
    ? `${browserRoot}/Default/Code Cache`
    : p.startsWith(`${browserRoot}/Default/GPUCache`)
      ? `${browserRoot}/Default/GPUCache`
      : `${browserRoot}/Default/Cache`;
  expect(classifyCache(p, extraArgs)).toEqual({ root: expectedRoot, prunable: false });
});

it.each([
  // Without a `user-data-dir` switch the managed launcher's own flag selects the layout the
  // filter was written against, so the caches under it are regenerable by construction.
  [`${browserRoot}/Default/Cache/file`, ["--window-size=1920,1080"]],
  [`${browserRoot}/Default/GPUCache/file_0`, ["--no-first-run", "--disable-gpu"]],
  [`${browserRoot}/Default/Code Cache/js/abc.123`, []],
])("still prunes the managed layout for extraArgs %p", (p, extraArgs) => {
  expect(classifyCache(p, extraArgs).prunable).toBe(true);
});

it("treats a fragment that only looks like a switch as ordinary argv", () => {
  // `--user-data-dir-extra=x` names no Chromium switch, so the managed layout still holds.
  expect(
    classifyCache(`${browserRoot}/Default/Cache/file`, ["--user-data-dir-extra=x"]).prunable,
  ).toBe(true);
});

it.runIf(process.platform !== "win32")(
  "keeps a redirected profile through a symlinked state alias archived",
  async () => {
    await withTempDir("backup-volatile-alias-", async (root) => {
      const actualState = path.join(root, "actual-state");
      const stateAlias = path.join(root, "state-link");
      const redirected = "browser/openclaw/user-data/Default/Cache/profile-data";
      await fs.mkdir(path.join(actualState, redirected, "Default"), { recursive: true });
      await fs.symlink(actualState, stateAlias);
      // Full backup anchors on the resolved root while the operator configures the alias.
      const canonicalState = await fs.realpath(actualState);
      const aliasPlan = {
        stateDirs: [canonicalState],
        chromiumExtraArgs: [`-user-data-dir=${path.join(stateAlias, redirected)}`],
      };
      const bookmarks = path.join(canonicalState, redirected, "Default", "Bookmarks");
      expect(classifyChromiumBrowserPath(bookmarks, aliasPlan)).toMatchObject({
        kind: "cache",
        prunable: false,
      });
      expect(isVolatileBackupPath(bookmarks, aliasPlan)).toBe(false);
      // The alias never has to be resolved: the presence of the switch alone is enough to
      // keep the whole profile, so a symlink cannot make a cache look disposable either.
      expect(
        isVolatileBackupPath(
          path.join(canonicalState, "browser/openclaw/user-data/Default/Code Cache/js/x"),
          aliasPlan,
        ),
      ).toBe(false);
    });
  },
);

it.each([
  [`${stateDir}/ipc/gateway.sock`, true],
  [`${stateDir}/audit/system-agent.jsonl.migrated.raw`, true],
  [`${stateDir}/logs/config-audit.jsonl.migrated.raw.quarantined-2026-09-17`, true],
  [`${stateDir}/audit/crestodian.jsonl.migrated.2.raw.quarantined-copy`, true],
  [`${stateDir}/logs/config-audit.jsonl.migrated`, false],
  [`${stateDir}/logs/config-audit.jsonl.migrated.quarantined-copy`, false],
  [`${stateDir}/browser/openclaw/user-data/SingletonSocket`, true],
  [`${stateDir}/sandbox/skills-workspaces/workspace-main`, true],
  [`${stateDir}/cache/control-ui-assets/generation/assets/app.js`, true],
  [`${stateDir}/tmp/plugin-captures/instance/captures/source.js`, true],
  [`${stateDir}/tmp/plugin-captures-saved/source.js`, false],
  [`${stateDir}/sessions/s-abc/meta.json`, false],
  [`${stateDir}/browser/openclaw/user-data/Preferences`, false],
  [`${stateDir}/browser/openclaw/user-data/nested/SingletonSocket`, false],
  [`${stateDir}/sandbox/workspaces/workspace-main/README.md`, false],
  [`${stateDir}/cache/other-product/artifact.bin`, false],
  [`${stateDir}/delivery-queue/subdir/job.json`, true],
  [`${stateDir}/delivery-queue/README.md`, false],
  ["/tmp/delivery-queue/file.json", false],
  // Chromium regenerable caches under browser/<profile>/user-data/
  [`${stateDir}/browser/openclaw/user-data/Default/Cache`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Cache/index`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Cache/Cache_Data/data_1`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Code Cache`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Code Cache/js/abc.123`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/GPUCache/file_0`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/DawnGraphiteCache/data_0`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/DawnWebGPUCache/entry`, true],
  // Chromium writes ShaderCache/GrShaderCache process-wide under user-data/, the
  // ambiguous position, so they stay archived there and are never a profile cache.
  [`${stateDir}/browser/openclaw/user-data/ShaderCache/cache.dat`, false],
  [`${stateDir}/browser/openclaw/user-data/GrShaderCache/log.txt`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/ShaderCache/cache.dat`, false],
  // A second profile shares the same cache rules.
  [`${stateDir}/browser/other/user-data/Default/Cache/file`, true],
  // `browser.extraArgs` is forwarded and Chromium accepts any `--profile-directory`,
  // so a cache-shaped name at the user-data root is a profile, not a regenerable
  // cache. Its durable data must survive a verified backup.
  [`${stateDir}/browser/openclaw/user-data/Cache/Bookmarks`, false],
  [`${stateDir}/browser/openclaw/user-data/Cache/Preferences`, false],
  [`${stateDir}/browser/openclaw/user-data/GPUCache/Bookmarks`, false],
  [`${stateDir}/browser/openclaw/user-data/Code Cache/History`, false],
  [`${stateDir}/browser/openclaw/user-data/ShaderCache/Preferences`, false],
  // Cache API storage has no network copy; an offline response must stay archived.
  [`${stateDir}/browser/openclaw/user-data/Default/Service Worker/CacheStorage/file`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Service Worker/CacheStorage`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/WebStorage/bucket/CacheStorage/file`, false],
  // A cache name below profile data is not a Chromium cache root.
  [`${stateDir}/browser/openclaw/user-data/Default/Extensions/abc/Cache/file`, false],
  // Non-cache durable profile data must be preserved.
  [`${stateDir}/browser/openclaw/user-data/Default/Bookmarks`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Cookies`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Local Storage/leveldb/000003.log`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/IndexedDB/example.indexeddb.leveldb/LOG`, false],
  [`${stateDir}/browser/openclaw/user-data/History`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Extensions/abc/manifest.json`, false],
])("classifies %s as volatile=%s", (p, expected) => {
  expect(isVolatileBackupPath(p, plan)).toBe(expected);
});
it("does not skip transient extensions without a state anchor", () => {
  expect(isVolatileBackupPath("/any/path/daemon.sock", { stateDirs: [] })).toBe(false);
});

it("normalizes parent traversal before matching volatile directories", () => {
  expectVolatile("sessions/../config.jsonl", false);
});

it("normalizes Windows-style separators before anchor checks", () => {
  const winStateDir = "C:\\openclaw\\state";
  expectVolatile("sessions\\s-abc\\transcript.jsonl", true, winStateDir);
  expectVolatile("sessions\\..\\config.jsonl", false, winStateDir);
});

it.runIf(process.platform !== "win32")("keeps Windows anchors absolute on POSIX", () => {
  const outside = path.resolve(
    "C:/openclaw/state/logs/config-audit.jsonl.migrated.raw.quarantined-copy",
  );
  expect(isVolatileBackupPath(outside, { stateDirs: ["C:\\openclaw\\state"] })).toBe(false);
});
it.each([
  "memory/main.sqlite.generation-writer.sqlite-wal",
  "memory/main.sqlite.tmp-11111111-2222-3333-4444-555555555555",
])("classifies transient reindex state: %s", (filePath) => {
  expect(isTransientSqliteBackupPath(filePath)).toBe(true);
});

it("preserves durable SQLite lock state", () => {
  expect(isTransientSqliteBackupPath("plugins/dedicated/cache.lock.sqlite")).toBe(false);
});
