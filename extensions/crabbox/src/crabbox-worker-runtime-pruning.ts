import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
export function createCrabboxRuntimePruningSource(): string {
  return String.raw`
    const removableBundles = async () => {
      const uid = process.getuid();
      const rootStat = fs.lstatSync(runtimeRoot);
      if (rootStat.uid !== uid || (rootStat.mode & 0o077) !== 0 || !rootStat.isDirectory() || fs.realpathSync(runtimeRoot) !== runtimeRoot) return;
      const safeFile = (file) => {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.dev !== rootStat.dev || fs.realpathSync.native(file) !== file) throw new Error("not a private bundle file");
        return stat;
      };
      const readMetadata = (file, limit) => {
        if (safeFile(file).size > limit) throw new Error("oversized bundle metadata");
        return JSON.parse(fs.readFileSync(file, "utf8"));
      };
      const roots = fs.readdirSync(runtimeRoot, { withFileTypes: true });
      if (roots.some((entry) => entry.name.startsWith("node-bootstrap-"))) return;
      // A replay, enrolled worker, or prepared checkout isn't an unused runtime-only machine.
      for (const boundary of [path.join(home, ".openclaw/cloud-workers"), ...["prepared", "workspaces", "git-seeds"].map((name) => path.join(path.dirname(runtimeRoot), name))]) {
        const stat = fs.lstatSync(boundary, { throwIfNoEntry: false });
        if (stat && (!stat.isDirectory() || fs.realpathSync(boundary) !== boundary || fs.readdirSync(boundary).length)) return;
      }
      const prefetch = path.join(runtimeRoot, ".prefetch");
      const prefetchStat = fs.lstatSync(prefetch);
      if (!prefetchStat.isFile() || prefetchStat.size > 4096 || prefetchStat.uid !== uid) return;
      const [active, node, tail, ...extra] = fs.readFileSync(prefetch, "utf8").split("\n");
      if (extra.length || tail !== "" || !path.isAbsolute(node) || !retained.has(path.basename(active)) || path.dirname(active) !== runtimeRoot || fs.realpathSync(active) !== active) return;
      // Estimate the extraction from the snapshot's existing inventory without reading its payload.
      // Both authenticated downloads coexist with the new package; allow 10% for metadata and growth.
      const inventoryPath = path.join(active, "node_modules/openclaw/node-runtime.manifest.json");
      const existing = readMetadata(inventoryPath, 32 * 1024 * 1024);
      if (!Array.isArray(existing) || !existing.length || existing.length > 250000) return;
      let peak = bootstrap.bytes + workerBundle.bytes;
      for (const entry of existing) {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) return;
        peak += Math.ceil(entry.size / before.bsize) * before.bsize;
      }
      if (!Number.isSafeInteger(peak) || before.bavail * before.bsize >= Math.ceil(peak * 1.1)) return;
      const toolchain = fs.realpathSync.native(node);
      if (toolchain.startsWith(runtimeRoot + path.sep)) retained.add(toolchain.slice(runtimeRoot.length + 1).split(path.sep)[0]);
      retained.add(bootstrap.sha256);
      const candidates = roots.filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && !retained.has(entry.name));
      if (!candidates.length || candidates.length > 64) return;
      // Recursive removal must not cross a nested or same-device bind mount.
      const mounts = spawnSync("/usr/bin/findmnt", ["--raw", "--noheadings", "--output", "TARGET,FSROOT"], { encoding: "utf8", timeout: ${resolveTimeoutMs("plugin.crabbox.runtime-mount-inspection", 1_000)}, maxBuffer: 1024 ** 2 });
      if (mounts.status !== 0 || mounts.error || !mounts.stdout.trim() || mounts.stdout.includes("\\")) return;
      const paths = mounts.stdout.trimEnd().split(/\s+/);
      const inside = (file, dir) => file === dir || file.startsWith(dir + path.sep);
      if (paths.some((p) => inside(p, path.dirname(runtimeRoot)) && inside(runtimeRoot, p))) return;
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const verified = [];
      for (const { name } of candidates) {
        const root = path.join(runtimeRoot, name);
        const dir = fs.lstatSync(root);
        if (!dir.isDirectory() || dir.uid !== uid || dir.dev !== rootStat.dev || (dir.mode & 0o077) || paths.some((p) => inside(p, root))) continue;
        if (![dir.birthtimeMs, dir.ctimeMs, dir.mtimeMs].every((time) => Number.isFinite(time) && time > 0 && time < cutoff)) continue;
        let blocks = 0;
        try {
          const pkg = path.join(root, "node_modules", "openclaw");
          const manifestPath = path.join(pkg, "node-runtime.manifest.json");
          const build = readMetadata(path.join(pkg, "node-runtime.json"), 65536);
          const manifest = readMetadata(path.join(pkg, "package.json"), 1024 * 1024);
          if (manifest.name !== "openclaw" || !build.buildId || manifest.version !== build.openclawVersion || build.install !== "bundle" || !build.platforms.some((p) => p.platform === process.platform && p.arch === process.arch && !p.prefix)) continue;
          const entries = readMetadata(manifestPath, 32 * 1024 * 1024);
          if (!Array.isArray(entries) || entries.length > 250000) continue;
          const expected = new Map(entries.map((entry) => ["node_modules/openclaw/" + entry.path.slice(8), entry]));
          if (entries.some((entry) => !entry.path.startsWith("package/")) || expected.size !== entries.length || !["package.json", "node-runtime.json", "openclaw.mjs"].every((file) => expected.has("node_modules/openclaw/" + file))) continue;
          const dirs = new Set(["", "node_modules/openclaw/worker-artifacts"]);
          for (const file of expected.keys()) {
            let dir = path.dirname(file);
            while (dir !== "." && !dirs.has(dir)) { dirs.add(dir); dir = path.dirname(dir); }
          }
          let bytes = 0;
          const verifyTree = async (relative) => {
            const directory = path.join(root, relative);
            const stat = fs.lstatSync(directory);
            if (!dirs.has(relative) || !stat.isDirectory() || stat.dev !== rootStat.dev || stat.uid !== uid) throw new Error("not a bundle directory");
            blocks += stat.blocks;
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
              const item = path.join(relative, entry.name);
              if (entry.isDirectory()) { await verifyTree(item); continue; }
              const file = path.join(root, item);
              const fileStat = safeFile(file);
              blocks += fileStat.blocks;
              const size = fileStat.size;
              bytes += size;
              if (bytes > 2 * 1024 ** 3) throw new Error("oversized bundle");
              if (file === manifestPath) continue;
              const owned = expected.get(item);
              const archive = /^node_modules\/openclaw\/worker-artifacts\/([a-f0-9]{64})\.tgz$/.exec(item);
              if (owned ? owned.size !== size : !archive) throw new Error("unknown bundle content");
              await verifyArchive(fs.createReadStream(file), { bytes: size, sha256: owned?.sha256 ?? archive[1] });
              expected.delete(item);
            }
          };
          await verifyTree("");
          if (expected.size) continue;
        } catch { continue; }
        verified.push({ root, blocks });
      }
      return verified;
    };
    const before = fs.statfsSync(runtimeRoot);
    const removable = await removableBundles().catch(() => []);
    let allocatedBytes = 0;
    for (const { root, blocks } of removable ?? []) {
      fs.rmSync(root, { recursive: true });
      allocatedBytes += blocks * 512;
    }
    const after = fs.statfsSync(runtimeRoot);
    console.error("CRABBOX_RUNTIME_PRUNE:generations=" + (removable?.length ?? 0) + " allocatedBytesRemoved=" + allocatedBytes + " availableBytesBefore=" + before.bavail * before.bsize + " availableBytesAfter=" + after.bavail * after.bsize);
`;
}
