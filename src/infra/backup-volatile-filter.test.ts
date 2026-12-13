import path from "node:path";
import { expect, it } from "vitest";
import {
  isChromiumCacheBackupPath,
  isTransientSqliteBackupPath,
  isVolatileBackupPath,
  resolveChromiumCacheRootPath,
} from "./backup-volatile-filter.js";

const stateDir = "/opt/openclaw/state";
const plan = { stateDirs: [stateDir] };
const expectVolatile = (relative: string, expected: boolean, root = stateDir) =>
  expect(isVolatileBackupPath(`${root}/${relative}`, { stateDirs: [root] })).toBe(expected);

it.each([
  [`${stateDir}/browser/openclaw/user-data/Default/Cache`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Cache/project/notes.txt`, true],
  [`${stateDir}/browser/openclaw/user-data/Default/Code Cache/js/abc.123`, true],
  // Only the managed-profile position counts; a cache-shaped profile root, a
  // process-wide shader cache, and a deeper cache-named directory are all archived.
  [`${stateDir}/browser/openclaw/user-data/Cache/Bookmarks`, false],
  [`${stateDir}/browser/openclaw/user-data/ShaderCache/cache.dat`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Extensions/abc/Cache/file`, false],
  [`${stateDir}/browser/openclaw/user-data/Default/Bookmarks`, false],
  [`${stateDir}/agents/main/notes.txt`, false],
])("recognizes %s as inside a pruned Chromium cache tree=%s", (p, expected) => {
  expect(isChromiumCacheBackupPath(p, plan)).toBe(expected);
});

it.each([
  [
    `${stateDir}/browser/openclaw/user-data/Default/Cache/project/notes.txt`,
    `${stateDir}/browser/openclaw/user-data/Default/Cache`,
  ],
  [
    `${stateDir}/browser/openclaw/user-data/Default/Code Cache`,
    `${stateDir}/browser/openclaw/user-data/Default/Code Cache`,
  ],
  // No pruned root above a cache-shaped profile root, a process-wide shader cache, or
  // ordinary profile data.
  [`${stateDir}/browser/openclaw/user-data/Cache/Bookmarks`, null],
  [`${stateDir}/browser/openclaw/user-data/ShaderCache/cache.dat`, null],
  [`${stateDir}/browser/openclaw/user-data/Default/Bookmarks`, null],
  [`${stateDir}/agents/main/notes.txt`, null],
])("resolves the pruned cache root of %s", (p, expected) => {
  expect(resolveChromiumCacheRootPath(p, plan)).toBe(expected);
});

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
