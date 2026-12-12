// Both frozen launcher formats use these same junction switch and interruption semantics.
export const LINK_SOURCE = String.raw`
function switchLink(target) {
  const temporary = path.join(prefix, ".openclaw.release-link-" + process.pid + "-" + Date.now());
  const old = fs.lstatSync(slot, { throwIfNoEntry: false }) ? fs.readlinkSync(slot) : null;
  fs.symlinkSync(linked(target), temporary, "junction");
  if (process.platform === "win32") fs.rmSync(slot, { force: true });
  fs.renameSync(temporary, slot);
  // As the store switch does, count retention age from deselection, not prepare.
  if (old) {
    let release = linked(old);
    while (path.dirname(release) !== release && path.dirname(release) !== path.join(prefix, "releases")) release = path.dirname(release);
    if (path.dirname(release) === path.join(prefix, "releases")) {
      try { const now = new Date(); fs.utimesSync(release, now, now); } catch {}
    }
  }
}
function followLegacySlot(attachCheckout = false) {
  const legacySlot = path.join(prefix, "lib", "node_modules", "openclaw");
  if (fs.lstatSync(legacySlot, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const selected = path.resolve(path.dirname(legacySlot), fs.readlinkSync(legacySlot));
    if (selected !== slot) {
      const id = path.relative(path.join(prefix, "releases"), selected).split(path.sep)[0];
      if (!id || id.startsWith(".") || selected !== path.join(prefix, "releases", id, "lib", "node_modules", "openclaw")) return;
      const temporary = legacySlot + ".follow-" + process.pid;
      const followText = process.platform === "win32" ? slot : path.relative(path.dirname(legacySlot), slot);
      fs.symlinkSync(followText, temporary, "junction");
      if (process.platform === "win32") {
        fs.rmSync(legacySlot, { force: true });
      }
      fs.renameSync(temporary, legacySlot);
    }
    if (!attachCheckout) return;
    try {
      const release = fs.realpathSync(slot);
      const gitdir = fs.readFileSync(path.join(release, ".git"), "utf8").trim().match(/^gitdir: (.+)$/)?.[1];
      if (!gitdir) return;
      const worktree = path.resolve(release, gitdir);
      const common = path.resolve(worktree, fs.readFileSync(path.join(worktree, "commondir"), "utf8").trim());
      if (path.basename(common) === ".git" && fs.statSync(common).isDirectory()) {
        const marker = path.join(common, "openclaw-launcher");
        const forwarding = path.join(prefix, "openclaw-launcher.mjs") + "\n";
        let current;
        try { current = fs.readFileSync(marker, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
        if (current === undefined) fs.writeFileSync(marker, forwarding, { flag: "wx" });
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
function finishSwitch() {
  if (fs.lstatSync(slot, { throwIfNoEntry: false })) return;
  const waiting = fs.readdirSync(prefix).filter((name) => name.startsWith(".openclaw.release-link-"))
    .map((name) => path.join(prefix, name))
    .sort((a, b) => fs.lstatSync(b).mtimeMs - fs.lstatSync(a).mtimeMs)[0];
  if (waiting) fs.renameSync(waiting, slot);
}
`;
