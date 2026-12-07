/** Runs inside the credential-stripped native installer, before executing any retained bytes. */
export const CRABBOX_RUNTIME_DELTA_SOURCE = `
  const acquireWorkerArchive = async (destination, reportPhase) => {
    for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const localPath = workerArchivePath(path.join(runtimeRoot, entry.name));
      try {
        await downloadArchive({ ...workerBundle, localPath }, undefined, destination, reportPhase, true);
        return;
      } catch { downloadAbort.signal.throwIfAborted(); }
    }
    await downloadArchive(workerBundle, tokens.workerBundle, destination, reportPhase);
  };
  const acquireRuntime = async (archive, stage) => {
    const retained = [];
    if (!bootstrap.localPath && bootstrap.manifestSha256) {
      for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name) || entry.name === bootstrap.sha256) continue;
        const root = path.join(runtimeRoot, entry.name, "node_modules", "openclaw");
        try {
          if (fs.realpathSync(root) !== root) continue;
          retained.push(root);
        } catch { /* Incomplete or unsafe retained installations supply no bytes. */ }
      }
    }
    if (!retained.length) { await downloadArchive(bootstrap, tokens.nodeBootstrap, archive); return; }
    setPhase("runtime delta manifest");
    const manifestFile = path.join(stage, "files.gz");
    await downloadArchive({ ...bootstrap, representation: "manifest", bytes: undefined, sha256: undefined }, tokens.nodeBootstrap, manifestFile);
    const manifest = JSON.parse(require("node:zlib").gunzipSync(fs.readFileSync(manifestFile), { maxOutputLength: 64 * 1024 * 1024 }));
    if (!Array.isArray(manifest) || manifest.length > 250000) throw new Error("Cloud worker runtime file inventory is invalid; rebuild the Gateway");
    const files = new Map();
    let expanded = 0;
    for (const entry of manifest) {
      const relative = entry.path;
      if (typeof relative !== "string" || !relative.startsWith("package/") || relative.includes("\\\\") || /[\\0\\r\\n]/.test(relative) || relative.length > 1024 || relative.split("/").length > 64 || relative.split("/").some((part) => !part || part === "." || part === "..") || files.has(relative) || !Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 511 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error("Cloud worker runtime file inventory is unsafe; rebuild the Gateway");
      expanded += entry.size;
      files.set(relative, entry);
    }
    if (expanded > 2 * 1024 ** 3 || files.get("package/node-runtime.manifest.json")?.sha256 !== bootstrap.manifestSha256) throw new Error("Cloud worker runtime inventory does not match the Gateway");
    const packageRoot = path.join(stage, "package");
    fs.mkdirSync(packageRoot, directoryOptions);
    const missing = Buffer.alloc(Math.ceil(manifest.length / 8));
    const missingPaths = new Set();
    let reused = 0;
    setPhase("runtime file reuse");
    const copyConcurrency = 8;
    for (let start = 0; start < manifest.length; start += copyConcurrency) {
      const outcomes = await Promise.allSettled(manifest.slice(start, start + copyConcurrency).map(async (entry, offset) => {
        const index = start + offset;
        downloadAbort.signal.throwIfAborted();
        const relative = entry.path.slice("package/".length);
        const destination = path.join(packageRoot, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true, ...directoryOptions });
        let matched = false;
        const sourceRelatives = [relative];
        // A verified cross-platform install moves its selected dependencies and retains the host tree.
        if (relative.startsWith("node_modules/")) sourceRelatives.push(".host-node_modules/" + relative.slice("node_modules/".length));
        else if (relative.includes("/node_modules/")) sourceRelatives.push(relative.slice(relative.indexOf("/node_modules/") + 1));
        for (const root of retained) {
          for (const sourceRelative of sourceRelatives) {
            const source = path.join(root, sourceRelative);
            let input; let output;
            try {
              if (await fsp.realpath(source) !== source) continue;
              input = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
              const stat = await input.stat();
              if (!stat.isFile() || stat.size !== entry.size) continue;
              output = await fsp.open(destination, "wx", 0o600);
              const hash = crypto.createHash("sha256");
              let bytes = 0;
              for await (const chunk of input.createReadStream({ autoClose: false, signal: downloadAbort.signal })) {
                bytes += chunk.length;
                if (bytes > entry.size) break;
                hash.update(chunk); await output.writeFile(chunk);
              }
              matched = bytes === entry.size && hash.digest("hex") === entry.sha256;
            } catch (error) { if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) throw error; }
            finally { await output?.close(); await input?.close(); }
            if (matched) break;
            fs.rmSync(destination, { force: true });
          }
          if (matched) break;
        }
        if (matched) { reused++; if (process.platform !== "win32") fs.chmodSync(destination, entry.mode); }
        else { missing[index >> 3] |= 1 << (index & 7); missingPaths.add(entry.path); }
      }));
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure) throw failure.reason;
    }
    if (!reused) {
      fs.rmSync(packageRoot, { recursive: true, force: true });
      await downloadArchive(bootstrap, tokens.nodeBootstrap, archive);
      return;
    }
    if (missingPaths.size) {
      setPhase("runtime delta download");
      const delta = path.join(stage, "missing.tgz");
      await downloadArchive({ ...bootstrap, representation: "files", selection: missing.toString("base64"), bytes: undefined, sha256: undefined }, tokens.nodeBootstrap, delta);
      await extractRuntimeArchive(delta, packageRoot, missingPaths);
      for (const relative of missingPaths) {
        const entry = files.get(relative);
        const file = path.join(stage, relative);
        const hash = crypto.createHash("sha256");
        let bytes = 0;
        for await (const chunk of fs.createReadStream(file, { signal: downloadAbort.signal })) { bytes += chunk.length; hash.update(chunk); }
        if (bytes !== entry.size || hash.digest("hex") !== entry.sha256) throw new Error("Cloud worker assembled runtime failed integrity verification; reprovision the worker");
      }
    }
    const pinned = fs.readFileSync(path.join(packageRoot, "node-runtime.manifest.json"));
    if (crypto.createHash("sha256").update(pinned).digest("hex") !== bootstrap.manifestSha256) throw new Error("Cloud worker runtime inventory does not match the Gateway");
    const inventory = JSON.parse(pinned);
    if (!Array.isArray(inventory) || inventory.length !== files.size - 1 || inventory.some((entry) => { const actual = files.get(entry.path); return !actual || actual.size !== entry.size || actual.mode !== entry.mode || actual.sha256 !== entry.sha256; })) throw new Error("Cloud worker assembled runtime inventory differs from its manifest pin; rebuild the Gateway");
    // npm still consumes a tarball and the existing exact dependency lock. Only its local
    // package's compressed-byte integrity changes; the pinned payload was verified above.
    if (bootstrap.install !== "npm") return { root: packageRoot };
    setPhase("runtime package preparation");
    await runTar(["-czf", archive, "-C", stage, "package"]);
    const hash = crypto.createHash("sha512");
    for await (const chunk of fs.createReadStream(archive, { signal: downloadAbort.signal })) hash.update(chunk);
    return { root: packageRoot, integrity: hash.digest("base64") };
  };
`;
