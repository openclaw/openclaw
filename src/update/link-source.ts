export const LINK_SOURCE = String.raw`
function fileSlot() {
  return process.platform === "win32" && fs.lstatSync(slot, { throwIfNoEntry: false })?.isFile();
}
function releaseRoot(id) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(id) || id.endsWith(".")) throw new Error("Invalid Windows release ID");
  let root = prefix;
  for (const part of ["releases", id, "openclaw"]) {
    root = path.join(root, part);
    if (!fs.lstatSync(root).isDirectory()) throw new Error("Invalid Windows release directory");
  }
  return root;
}
function servingRoot() {
  return fileSlot() ? releaseRoot(fs.readFileSync(slot, "utf8")) : slot;
}
function selectedRoot() {
  return fileSlot() ? servingRoot() : linked(fs.readlinkSync(slot));
}
function switchLink(target) {
  const temporary = path.join(prefix, ".openclaw.release-link-" + process.pid + "-" + Date.now());
  const old = fs.lstatSync(slot, { throwIfNoEntry: false }) ? selectedRoot() : null;
  if (fileSlot()) {
    const id = path.basename(path.dirname(linked(target)));
    if (releaseRoot(id) !== linked(target)) throw new Error("Invalid Windows release target");
    replaceFile(slot, id);
  } else {
    fs.symlinkSync(linked(target), temporary, "junction");
    if (process.platform === "win32") fs.rmSync(slot, { force: true });
    fs.renameSync(temporary, slot);
  }
  // As the store switch does, count retention age from deselection, not prepare.
  if (old) {
    let release = linked(old);
    while (path.dirname(release) !== release && path.dirname(release) !== path.join(prefix, "releases")) release = path.dirname(release);
    if (path.dirname(release) === path.join(prefix, "releases")) {
      try { const now = new Date(); fs.utimesSync(release, now, now); } catch {}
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
