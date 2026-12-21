import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { declareSandboxDocumentation } from "../../src/agents/sandbox/documentation.js";
import { listDirectoryTreeStrict } from "../../src/infra/directory-walk.js";
import { root, type Root } from "../../src/infra/fs-safe.js";

const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-docs-bench-"));
const signal = new AbortController().signal;
try {
  const docs = await declareSandboxDocumentation({
    workspaceDir,
    skillsWorkspaceDir: workspaceDir,
    workspaceAccess: "rw",
    workdir: "/workspace",
    assertCurrent: () => signal.throwIfAborted(),
  });
  assert(docs);
  const target = docs.mount.hostPath;
  const marker = await fs.readFile("docs/docs.json");
  const guide = "gateway/sandboxing/docker-backend.md";
  const expected = await fs.readFile(path.join("docs", guide));
  const count = process.argv.includes("--counts");
  let targetReads = 0;
  if (count) {
    const prototype = Object.getPrototypeOf(await root(target)) as Root;
    const read = prototype.read;
    prototype.read = function (name, options) {
      if (this.rootDir === target) {
        targetReads++;
      }
      return read.call(this, name, options);
    };
  }
  for (const scenario of ["fresh", "recreate"]) {
    targetReads = 0;
    const cpu = process.cpuUsage();
    const started = performance.now();
    await docs.beforeCreate();
    const readyMs = performance.now() - started;
    const usage = process.cpuUsage(cpu);
    const rss = process.memoryUsage().rss;
    assert((await fs.readFile(path.join(target, "docs.json"))).equals(marker));
    assert((await fs.readFile(path.join(target, guide))).equals(expected));
    const files = (await listDirectoryTreeStrict(target)).filter((entry) => entry.dirent.isFile());
    console.log(
      JSON.stringify({
        scenario,
        files: files.length,
        ...(count
          ? { targetReads }
          : {
              readyMs,
              cpuMs: (usage.user + usage.system) / 1000,
              rss,
              maxRssKiB: process.resourceUsage().maxRSS,
              load: os.loadavg(),
            }),
      }),
    );
  }
} finally {
  await fs.rm(workspaceDir, { recursive: true, force: true });
}
