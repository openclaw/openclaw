import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export function ownedDirectory(dir: string) {
  const stat = lstatSync(dir);
  assert(
    stat.isDirectory() && stat.uid === process.geteuid?.() && realpathSync(dir) === dir,
    "Expected a dedicated fixture directory at " + dir,
  );
  return dir;
}

export function absent(file: string) {
  assert(!lstatSync(file, { throwIfNoEntry: false }), "Expected an unused path at " + file);
  return file;
}

export function settings(campaign = false) {
  const { values, positionals: actions } = parseArgs({
    allowPositionals: campaign,
    options: {
      root: { type: "string" },
      node: { type: "string" },
      pnpm: { type: "string" },
      owner: { type: "string" },
      "tool-dir": { type: "string", default: import.meta.dirname },
    },
  });
  assert(
    values.root && values.node && values.pnpm && (!campaign || actions.length),
    "Pass --root, --node, --pnpm and a campaign action when measuring",
  );
  assert.equal(process.platform, "linux", "Projection measurements require Linux");
  const root = ownedDirectory(realpathSync(values.root));
  const marker = join(root, ".projection-write-fixture");
  assert(
    lstatSync(marker).isFile() && readFileSync(marker, "utf8") === "projection-write-cost-v1\n",
    "Expected a projection-write-cost-v1 marker",
  );
  const node = realpathSync(values.node);
  const pnpm = realpathSync(values.pnpm);
  const mount = ownedDirectory(join(root, "mount"));
  const store = ownedDirectory(join(root, "store"));
  const env = {
    PATH: dirname(node) + ":" + process.env.PATH,
    HOME: ownedDirectory(join(root, "home")),
    TMPDIR: ownedDirectory(join(root, "tmp")),
    CI: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, { cwd: root, env, encoding: "utf8" }).trim();
  const mounted = (dir: string) =>
    run("findmnt", "-rn", "-o", "FSTYPE,SOURCE,FSROOT", "--mountpoint", dir);
  assert.match(
    mounted(mount),
    /^btrfs \/dev\/loop\d+ \/$/u,
    "Expected a dedicated btrfs loop mount",
  );
  assert.match(mounted(store), /^tmpfs \S+ \/$/u, "Expected a dedicated tmpfs mount");
  return {
    actions,
    root,
    node,
    pnpm,
    mount,
    store,
    env,
    run,
    owner: values.owner && realpathSync(values.owner),
    tools: realpathSync(values["tool-dir"]),
  };
}
