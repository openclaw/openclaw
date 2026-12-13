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
  // `browser.extraArgs` is appended after OpenClaw's own `--user-data-dir`, and Chromium
  // keeps the last switch, so an operator can relocate the data root onto — or below — a
  // cache position. Either way that position holds durable profile data.
  [`--user-data-dir=${browserRoot}/Default/Cache`, `${browserRoot}/Default/Cache`],
  [`--user-data-dir=${browserRoot}/Default/Cache/profile-data`, `${browserRoot}/Default/Cache`],
  [
    `--user-data-dir=${browserRoot}/Default/Cache/profile-data`,
    `${browserRoot}/Default/Cache/profile-data/Default/Bookmarks`,
  ],
  // Chromium's command-line parser accepts a single hyphen for any switch, so the
  // forwarded spelling may drop one and still relocate the data root.
  [`-user-data-dir=${browserRoot}/Default/Cache`, `${browserRoot}/Default/Cache`],
  [
    `-user-data-dir=${browserRoot}/Default/Cache/profile-data`,
    `${browserRoot}/Default/Cache/profile-data/Default/Bookmarks`,
  ],
  ["-user-data-dir", `${browserRoot}/Default/Cache`],
  [
    `-user-data-dir ${browserRoot}/Default/Cache/profile-data`,
    `${browserRoot}/Default/Cache/profile-data/Default/Bookmarks`,
  ],
  // A value the backup cannot resolve is not evidence that the tree is disposable.
  ["--user-data-dir", `${browserRoot}/Default/Cache`],
  ["--user-data-dir=relative-profile", `${browserRoot}/Default/Cache`],
])("keeps the cache position archived for extraArgs %s", (arg, p) => {
  const extraArgs = arg.includes(" ") ? arg.split(" ") : [arg];
  expect(classifyCache(p, extraArgs)).toEqual({
    root: `${browserRoot}/Default/Cache`,
    prunable: false,
  });
});

it.each([
  ["--window-size=1920,1080", `${browserRoot}/Default/GPUCache/file_0`],
  // Spelling the default root out explicitly selects the same layout OpenClaw launches.
  [`--user-data-dir=${browserRoot}`, `${browserRoot}/Default/Cache/file`],
  [`--user-data-dir=${browserRoot}/`, `${browserRoot}/Default/Code Cache/js/abc.123`],
  [`-user-data-dir=${browserRoot}`, `${browserRoot}/Default/GPUCache/file_0`],
  // The redirect lands outside this profile, so nothing below the cache position is live.
  ["--user-data-dir=/srv/chrome-profile", `${browserRoot}/Default/Cache/file`],
  // A sibling cache is still a cache when the redirect names another cache directory.
  [`--user-data-dir=${browserRoot}/Default/Cache`, `${browserRoot}/Default/Code Cache/js/abc.123`],
  // Neither spelling changes what an unrelated redirect means for this profile.
  ["-user-data-dir=/srv/chrome-profile", `${browserRoot}/Default/Cache/file`],
])("still prunes the default layout for extraArgs %s", (arg, p) => {
  expect(classifyCache(p, [arg]).prunable).toBe(true);
});

it("honors the last --user-data-dir the launcher forwards", () => {
  const last = `${browserRoot}/Default/Cache`;
  expect(
    classifyCache(`${last}/Default/Bookmarks`, [
      `--user-data-dir=${browserRoot}`,
      `--user-data-dir=${last}`,
    ]).prunable,
  ).toBe(false);
  // The spellings are interchangeable, so a later single-hyphen switch still wins.
  expect(
    classifyCache(`${last}/Default/Bookmarks`, [
      `-user-data-dir=${browserRoot}`,
      `-user-data-dir=${last}`,
    ]).prunable,
  ).toBe(false);
});

it.runIf(process.platform !== "win32")(
  "compares a redirect through a symlinked state alias in the backup root's namespace",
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
      // A sibling cache is still disposable: only the redirected position is live data.
      expect(
        isVolatileBackupPath(
          path.join(canonicalState, "browser/openclaw/user-data/Default/Code Cache/js/x"),
          aliasPlan,
        ),
      ).toBe(true);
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
