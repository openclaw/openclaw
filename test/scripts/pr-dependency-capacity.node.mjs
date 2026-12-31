import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  closeSync,
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const owner = resolve("scripts/pr-lib/materialize-dependencies.mjs");
const lifetime = resolve("scripts/pr-lib/cache-lifetime.mjs");
const exporter = resolve("scripts/pr-lib/export-tree.sh");
const wrapper = readFileSync("scripts/pr", "utf8");
const bootstrap = wrapper.split("<<'EOF_TOOLING'\n")[1].split("\nEOF_TOOLING")[0];
const functions = wrapper.slice(
  wrapper.indexOf("pr_collect_dependencies() {"),
  wrapper.indexOf("\n# Select trusted wrapper code"),
);
assert.ok(functions.startsWith("pr_collect_dependencies() {"));
const floor = 8 * 1024 ** 3;
const bootstrapRevision = "b".repeat(40);
const lock = "lockfileVersion: '9.0'\n";
const key = (index) => index.toString(16).padStart(64, "0");

function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  return ["dev", "ino", "uid", "mode"].map((name) => String(stat[name]));
}

function succeeded(result, phase = "command") {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, phase + ": " + result.stdout + result.stderr);
}

function measured(result, readings) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, new RegExp(`capacity-probes=${readings.length}\\n$`));
  return result;
}

function fixture(t) {
  // openclaw-temp-dir: allow dependency-free producer fixture with exact cleanup.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-install-capacity-")));
  t.after(() => {
    rmSync(root, { recursive: true });
    assert.equal(existsSync(root), false);
  });
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(join(repo, ".git"));
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}\n');
  const env = {
    PATH: bin + delimiter + process.env.PATH,
    HOME: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    NODE_DISABLE_COMPILE_CACHE: "1",
    TSX_DISABLE_CACHE: "1",
  };
  const run = (command, args, options = {}) =>
    spawnSync(command, args, {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 ** 2,
      ...options,
    });
  const dependencies = { tsx: "1.0.0" };
  writeFileSync(join(repo, "package.json"), JSON.stringify({ dependencies }));
  writeFileSync(join(repo, "pnpm-lock.yaml"), lock);
  const revision = "a".repeat(40);
  const files = ["package.json", "pnpm-lock.yaml"];
  const listing = files
    .map((name) => {
      const bytes = readFileSync(join(repo, name));
      return `100644 blob ${createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")}\t${name}\0`;
    })
    .join("");
  writeFileSync(
    join(bin, "pnpm"),
    `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
if (process.argv[2] === 'exec') {
  if (process.env.PR_TEST_RUNTIME_PROBE === 'unavailable') process.exit(1);
  if (process.env.PR_TEST_RUNTIME_PROBE === 'warning') process.stderr.write('fixture pnpm diagnostic\\n');
  if (process.env.PR_TEST_RUNTIME_PROBE === 'wrong-output') { process.stdout.write('{}\\n'); process.exit(0); }
  const child = require('node:child_process').spawnSync(process.argv[3], process.argv.slice(4), {
    stdio:'inherit', env:{...process.env, PATH:path.join(process.cwd(), 'node_modules/.bin') + path.delimiter + process.env.PATH},
  });
  if (process.env.PR_TEST_RUNTIME_PROBE === 'extra-output') process.stdout.write('extra\\n');
  process.exit(process.env.PR_TEST_RUNTIME_PROBE === 'nonzero' ? 1 : (child.status ?? 1));
}
const root = process.argv[2] === '-C' ? process.argv[3] : process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
for (const [name, version] of Object.entries({...manifest.devDependencies, ...manifest.dependencies})) {
  const target = path.join(root, 'node_modules', name);
  fs.mkdirSync(target, {recursive:true});
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({name, version}));
}
fs.mkdirSync(path.join(root, 'node_modules/.pnpm'), {recursive:true});
fs.copyFileSync(path.join(root, 'pnpm-lock.yaml'), path.join(root, 'node_modules/.pnpm/lock.yaml'));
fs.appendFileSync(${JSON.stringify(join(root, "installed"))}, 'install\\n');
if (['shadow', 'symlink'].includes(process.env.PR_TEST_RUNTIME_PROBE)) {
  fs.mkdirSync(path.join(root, 'node_modules/.bin'), {recursive:true});
  if (process.env.PR_TEST_RUNTIME_PROBE === 'symlink') {
    fs.symlinkSync(process.execPath, path.join(root, 'node_modules/.bin/node'));
  } else {
    fs.writeFileSync(path.join(root, 'node_modules/.bin/node'), '#!' + process.execPath +
      '\\nrequire("node:fs").writeFileSync(' + JSON.stringify(${JSON.stringify(join(root, "opaque-node-ran"))}) + ', "executed");' +
      '\\nrequire("node:child_process").spawnSync(' + JSON.stringify(process.execPath) + ', process.argv.slice(2), {stdio:"inherit"});\\n', {mode:0o700});
  }
}
`,
    { mode: 0o700 },
  );
  const preload = (readings, refuseRemoval = false, blockedRetired = "", unlock = "") =>
    "data:text/javascript," +
    encodeURIComponent(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import cp from 'node:child_process';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[1] === '-' || process.argv[1] === undefined || process.argv[1] === ${JSON.stringify(lifetime)}) {
const readings = ${JSON.stringify(readings)}; let calls = 0;
const mutex = ${JSON.stringify(join(root, ".cache/openclaw/pr-dependencies/v3/.metadata-lock"))};
if (process.env.PR_TEST_COUNT_CACHE_LOCKS) {
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (path, ...args) => {
    const result = mkdir(path, ...args);
    if (path === mutex) fs.appendFileSync(${JSON.stringify(join(root, "cache-locks"))}, 'lock\\n');
    return result;
  };
}
const unlock = ${JSON.stringify(unlock)};
if (unlock) {
  const release = fs.rmdirSync;
  fs.rmdirSync = (path, ...args) => {
    if (path !== mutex) return release(path, ...args);
    if (unlock === 'refuse') throw new Error('fixture unlock refused');
    release(path, ...args);
    fs.renameSync(unlock, ${JSON.stringify(join(root, "original"))});
    fs.mkdirSync(unlock, {mode:0o700});
  };
}
if (${JSON.stringify(blockedRetired)}) {
  const remove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (String(path).startsWith(${JSON.stringify(join(root, ".cache/openclaw/pr-dependencies/v3/retired-"))})) {
      assert.ok(!fs.existsSync(mutex));
      fs.appendFileSync(${JSON.stringify(join(root, "retire-attempts"))}, String(path) + '\\n');
      if (path === ${JSON.stringify(blockedRetired)}) throw Object.assign(new Error('fixture retirement denied'), {code:'EACCES'});
    }
    return remove(path, options);
  };
}
const repo = ${JSON.stringify(repo)}, revision = ${JSON.stringify(revision)};
const parent = process.argv[1] === '-' ? join(${JSON.stringify(root)}, '.cache/openclaw/pr-dependencies/v3') : ${JSON.stringify(root)};
let stage;
const publishPeer = (probe) => {
  const peer = process.env.PR_TEST_TOOLING_PUBLICATION;
  if (peer && Number(process.env.PR_TEST_PUBLICATION_PROBE) === probe) {
    assert.ok(peer.startsWith(join(parent, 'shared-pr-tooling-')));
    fs.renameSync(join(parent, 'ready-peer'), peer);
  }
};
const git = (args) => {
  if (args[2] === '--no-lazy-fetch') args = args.filter((_, index) => index !== 2);
  const [option, cwd, command, ...rest] = args;
  assert.equal(option, '-C');
  if (command === 'config' && rest.includes('--get')) return '';
  if (command === 'remote') return 'file://' + repo;
  if (command === 'merge-base') return revision;
  if (command === 'show') {
    if (rest[0].endsWith(':pnpm-lock.yaml')) {
      if (process.env.PR_TEST_LOCK_ENTRY === 'missing-object') throw new Error('fixture lock object missing');
      assert.ok(!['missing', 'symlink', 'tree'].includes(process.env.PR_TEST_LOCK_ENTRY), 'ineligible lock blob read');
    }
    return fs.readFileSync(join(repo, rest[0].split(':')[1]), 'utf8');
  }
  if (command === 'ls-files' || command === 'ls-tree' && rest.includes('HEAD')) return '';
  if (command === 'ls-tree') {
    const rows = ${JSON.stringify(listing)}.split('\\0').filter(Boolean);
    const entry = process.env.PR_TEST_LOCK_ENTRY;
    const selected = rest.includes('--');
    if (selected) {
      assert.deepEqual(rest, ['-z', revision, '--', 'pnpm-lock.yaml']);
      if (entry === 'git-error') throw new Error('fixture lock metadata failed');
    }
    return rows.filter(row => (!selected || row.endsWith('\\tpnpm-lock.yaml')) &&
      !(entry === 'missing' && row.endsWith('\\tpnpm-lock.yaml')))
      .map(row => row.endsWith('\\tpnpm-lock.yaml') && ['symlink', 'tree'].includes(entry)
        ? row.replace('100644 blob', entry === 'symlink' ? '120000 blob' : '040000 tree') : row)
      .map(row => row + '\\0').join('');
  }
  if (command === 'rev-parse') {
    if (rest.includes('--git-common-dir')) {
      if (cwd === stage) publishPeer(0);
      return join(repo, '.git');
    }
    if (rest.includes('--absolute-git-dir')) return join(repo, '.git/worktrees', cwd.split('/').at(-1));
    if (rest.includes('--is-inside-work-tree')) return 'true';
    if (rest.includes('--show-toplevel')) return cwd;
    return revision;
  }
  if (command === 'worktree' && rest[0] === 'list') {
    if (process.env.PR_TEST_COUNT_ROSTER) fs.appendFileSync(${JSON.stringify(join(root, "roster-attempts"))}, 'roster\\n');
    if (process.env.PR_TEST_ROSTER_ERROR) throw new Error('fixture optional roster unavailable');
    assert.ok(!process.env.PR_TEST_LOCK_ENTRY, 'ineligible lock executed donor discovery');
    return fs.readdirSync(${JSON.stringify(root)}).filter(name => name.startsWith('shared-pr-tooling-'))
      .map(name => 'worktree ' + join(${JSON.stringify(root)}, name) + '\\0\\0').join('');
  }
  if (command === 'worktree' && rest[0] === 'repair') {
    assert.ok(fs.existsSync(rest[1]));
    return '';
  }
  if (command === 'worktree' && rest[0] === 'remove') {
    assert.equal(rest[1], '--force');
    assert.ok(rest[2].startsWith(${JSON.stringify(join(root, "shared-pr-tooling-staging-"))}));
    fs.rmSync(rest[2], {recursive:true});
    return '';
  }
  if (command === 'worktree' && rest[0] === 'add') {
    stage = rest[2];
    for (const name of ${JSON.stringify(files)}) fs.copyFileSync(join(repo, name), join(rest[2], name));
    return '';
  }
  assert.fail('unexpected fixture Git command');
};
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  const materializer = process.env.PR_TEST_SELECTED_MATERIALIZER || ${JSON.stringify(owner)};
  if (command === 'pnpm' || command === process.execPath && args[0] === materializer) {
    assert.ok(!fs.existsSync(mutex));
  }
  if (command === 'pnpm') {
    if (args[0] === 'exec') {
      assert.equal(options.timeout, 10_000);
      assert.equal(options.killSignal, 'SIGKILL');
      if (process.env.PR_TEST_RUNTIME_PROBE === 'timeout') return {status:null, error:Object.assign(new Error('fixture runtime probe timeout'), {code:'ETIMEDOUT'}), signal:'SIGKILL', stdout:'', stderr:''};
    } else assert.equal(options.killSignal, undefined);
  }
  if (command === 'python3' && args[4] === 'retire') {
    const { candidates, limit } = JSON.parse(options.input);
    if (candidates.every(item => item.pending)) {
      const results = candidates.slice(0, limit).map(({id, path}) => {
        assert.ok(path.startsWith(${JSON.stringify(join(root, "pending-"))}));
        assert.ok(!fs.existsSync(path) && !fs.existsSync(id));
        return {id, state:'retired'};
      });
      return {status:0, stdout:JSON.stringify({results})};
    }
  }
  if (command === 'git' || command === '/usr/bin/git') {
    if (args[0] === '--no-lazy-fetch' && args[1] === '--version') {
      assert.equal(args.length, 2);
      assert.equal(options.killSignal, 'SIGKILL');
      if (process.env.PR_TEST_CAPABILITY_FAILURE === 'signal') return {status:129, signal:'SIGTERM', stderr:''};
      if (process.env.PR_TEST_CAPABILITY_FAILURE) return {status:129, error:Object.assign(new Error('fixture capability launch failed'), {code:process.env.PR_TEST_CAPABILITY_FAILURE}), stderr:''};
      if (process.env.PR_TEST_NEAR_BUDGET) {
        const near = process.hrtime.bigint() + 29_500_000_000n;
        process.hrtime.bigint = () => near;
      }
      return {status:process.env.PR_TEST_OLD_GIT ? 129 : 0, stdout:'git version 2.56.0\\n', stderr:''};
    }
    assert.ok(!process.env.PR_TEST_OLD_GIT || !args.includes('--no-lazy-fetch'), 'unsupported guarded discovery');
    if (process.env.PR_TEST_ROSTER_TIMEOUT && args[2] === 'worktree' && args[3] === 'list') {
      assert.equal(options.killSignal, 'SIGKILL');
      return {status:null, error:Object.assign(new Error('fixture roster timeout'), {code:'ETIMEDOUT'}), signal:'SIGKILL', stdout:'', stderr:''};
    }
    if (${JSON.stringify(refuseRemoval)} && args[2] === 'worktree' && args[3] === 'remove') {
      return {status:1, stdout:'', stderr:'fixture removal refused'};
    }
    const stdout = git(args);
    return {status:args[2] === 'config' && !(args.includes('openclaw.pr.toolingRoot') && process.env.PR_TEST_CONFIGURED_EMPTY === '1') ? 1 : 0, stdout, stderr:''};
  }
  if (command === process.execPath && args[0] === materializer) {
    if (process.env.PR_TEST_SELECTED_MATERIALIZER) assert.equal(args.length, 3);
    const [, modules, target] = args;
    assert.ok(modules.startsWith(${JSON.stringify(root + "/")}));
    assert.ok(target.startsWith(${JSON.stringify(root + "/")}));
    if (args[3] === '--published-tooling') {
      assert.match(args[4], /^[0-9]+$/);
      const childRemaining = BigInt(args[4]) - process.hrtime.bigint();
      assert.ok(childRemaining > 0n && childRemaining < BigInt(options.timeout) * 1_000_000n);
      assert.ok(options.timeout <= 10_000);
      assert.equal(options.killSignal, 'SIGKILL');
      fs.appendFileSync(${JSON.stringify(join(root, "automatic-attempts"))}, modules + '\\n');
      if (process.env.PR_TEST_DONOR_REFUSAL === 'signal') return {status:78, signal:'SIGTERM', stderr:''};
      if (['timeout', 'partial-timeout'].includes(process.env.PR_TEST_DONOR_REFUSAL)) {
        if (process.env.PR_TEST_DONOR_REFUSAL === 'partial-timeout') {
          fs.mkdirSync(target);
          fs.writeFileSync(join(target, 'sentinel'), 'partial projection');
        }
        return {status:78, error:Object.assign(new Error('fixture materializer timeout'), {code:'ETIMEDOUT'}), signal:'SIGKILL', stderr:''};
      }
      if (process.env.PR_TEST_DONOR_REFUSAL === 'budget') {
        process.hrtime.bigint = () => BigInt(args[4]) + 31_000_000_000n;
        return {status:78, stderr:''};
      }
      if (process.env.PR_TEST_DONOR_REFUSAL === 'hard') return {status:1, stderr:'fixture lifetime failure'};
      if (process.env.PR_TEST_DONOR_REFUSAL === 'historical') return {status:1, stderr:"Installed scripts/pr dependency 'tsx' has version 0; the trust anchor requires 1."};
      if (process.env.PR_TEST_DONOR_REFUSAL === 'destination') {
        fs.mkdirSync(target);
        return {status:78, stderr:''};
      }
    }
    if (!fs.existsSync(modules)) return {status:78, stderr:''};
    const expected = JSON.parse(fs.readFileSync(join(repo, 'package.json'))).dependencies;
    if (Object.entries(expected).some(([name, version]) =>
      !fs.existsSync(join(modules, name, 'package.json')) ||
      JSON.parse(fs.readFileSync(join(modules, name, 'package.json'))).version !== version)) return {status:78, stderr:''};
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target);
      for (const name of fs.readdirSync(modules)) fs.symlinkSync(join(modules, name), join(target, name), 'dir');
    }
    return {status:0, stderr:''};
  }
  return spawn(command, args, options);
};
cp.execFileSync = (command, args, options) => {
  if (command === 'git' || command === '/usr/bin/git') {
    if (args.includes('--no-lazy-fetch') && (args.includes('pnpm-lock.yaml') || args.some(arg => arg.endsWith(':pnpm-lock.yaml')))) {
      assert.equal(options.killSignal, 'SIGKILL');
      assert.ok(options.timeout > 0 && options.timeout <= 30_000);
      if (process.env.PR_TEST_LOCK_ENTRY === (args.includes('show') ? 'read-timeout' : 'metadata-timeout')) {
        throw Object.assign(new Error('fixture lock timeout'), {code:'ETIMEDOUT', signal:'SIGKILL'});
      }
    }
    return git(args[0] === '--no-lazy-fetch' ? args.slice(1) : args);
  }
  assert.equal(command, 'bash');
  assert.equal(args[0], '-p');
  assert.equal(args[1], ${JSON.stringify(exporter)});
  stage = args[5];
  fs.appendFileSync(${JSON.stringify(join(root, "exported"))}, 'export\\n');
  for (const name of ${JSON.stringify(files)}) fs.copyFileSync(join(repo, name), join(stage, name));
  return '';
};
fs.statfsSync = (path) => {
  assert.equal(path, calls === 0 ? parent : stage);
  assert.ok(calls < readings.length, 'unexpected capacity probe');
  const value = readings[calls++];
  publishPeer(calls);
  if (value === 'error') throw new Error('fixture statfs failure');
  if (value === 'invalid') return {bsize: 0n, bavail: 99n};
  return {bsize: 1n, bavail: BigInt(value), bfree: 100n * 1024n ** 3n};
};
syncBuiltinESMExports();
process.on('exit', () => console.error('capacity-probes=' + calls));
}
`);
  const runFrozen = (anchor, fd, readings, helper, publisher, cacheOwner = lifetime) =>
    run(
      process.execPath,
      [
        "--import",
        preload(readings),
        ...(publisher ? ["--import", publisher] : []),
        "--input-type=module",
        "-",
        env.PR_TEST_SELECTED_MATERIALIZER || owner,
        repo,
        join(anchor, "node_modules"),
        revision,
        helper,
        bootstrapRevision,
        cacheOwner,
        "bash",
        "-p",
        exporter,
      ],
      {
        input: bootstrap,
        env: {
          ...env,
          OPENCLAW_PR_GIT: "/usr/bin/git",
          OPENCLAW_PR_CACHE_COLLECTION_PID:
            !publisher && helper === lifetime && !env.PR_TEST_PENDING_COLLECTION
              ? String(process.pid)
              : "",
        },
        stdio: ["pipe", "pipe", "pipe", ...Array(6).fill("ignore"), fd ?? "ignore"],
      },
    );
  return { root, repo, env, run, runFrozen, revision, preload };
}

function publishedWrapperFixture(t) {
  const f = fixture(t);
  f.env.OPENCLAW_PR_DEFER_CACHE_COLLECTION = "1";
  f.env.PR_TEST_COUNT_ROSTER = "1";
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const name = "shared-pr-tooling-" + digest(`${f.repo}\0${lock}`).slice(0, 16);
  const published = join(f.root, name);
  for (const [root, version] of [
    [f.repo, "0.0.0-stale"],
    [published, "1.0.0"],
  ]) {
    mkdirSync(join(root, "node_modules/tsx"), { recursive: true });
    writeFileSync(
      join(root, "node_modules/tsx/package.json"),
      JSON.stringify({ name: "tsx", version }),
    );
  }
  mkdirSync(join(published, "node_modules/.pnpm"));
  const installed = join(published, "node_modules/.pnpm/tsx");
  renameSync(join(published, "node_modules/tsx"), installed);
  symlinkSync(installed, join(published, "node_modules/tsx"), "dir");
  const admin = join(f.repo, ".git/worktrees", name);
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "gitdir"), join(published, ".git") + "\n");
  writeFileSync(join(published, ".git"), "gitdir: " + admin + "\n");
  writeFileSync(join(published, "pnpm-lock.yaml"), lock);
  writeFileSync(join(published, "node_modules/.pnpm/lock.yaml"), lock);
  writeFileSync(
    join(published, ".openclaw-shared-tooling"),
    JSON.stringify({
      version: 1,
      key: name,
      sourceLock: digest(lock),
      installedLock: digest(lock),
      runtime: {
        platform: process.platform,
        arch: process.arch,
        modules: process.versions.modules,
        node: process.version,
      },
    }),
  );
  const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.published`);
  mkdirSync(anchor, { mode: 0o700 });
  writeFileSync(join(anchor, "package.json"), readFileSync(join(f.repo, "package.json")));
  return { f, published, anchor };
}

test(
  "frozen wrappers reuse a runtime-qualified published sibling after canonical drift",
  { skip: process.platform === "win32" },
  (t) => {
    const { f, published, anchor } = publishedWrapperFixture(t);
    const fd = openSync(anchor, "r");
    try {
      const started = performance.now();
      const result = f.runFrozen(anchor, fd, [floor, floor], lifetime);
      t.diagnostic(`wrapper_ms=${(performance.now() - started).toFixed(3)}`);
      succeeded(result);
      const projected = realpathSync(join(anchor, "node_modules/tsx"));
      assert.equal(JSON.parse(readFileSync(join(projected, "package.json"))).version, "1.0.0");
      assert.equal(
        JSON.parse(readFileSync(join(f.repo, "node_modules/tsx/package.json"))).version,
        "0.0.0-stale",
      );
      assert.deepEqual(
        {
          published: projected === realpathSync(join(published, "node_modules/tsx")),
          exports: existsSync(join(f.root, "exported"))
            ? readFileSync(join(f.root, "exported"), "utf8").trim().split("\n").length
            : 0,
          installs: existsSync(join(f.root, "installed"))
            ? readFileSync(join(f.root, "installed"), "utf8").trim().split("\n").length
            : 0,
          privatePublications: existsSync(join(f.root, ".cache/openclaw/pr-dependencies/v3"))
            ? readdirSync(join(f.root, ".cache/openclaw/pr-dependencies/v3")).filter((name) =>
                /^[a-f0-9]{64}$/.test(name),
              ).length
            : 0,
        },
        { published: true, exports: 0, installs: 0, privatePublications: 0 },
      );
    } finally {
      closeSync(fd);
    }
  },
);

test(
  "ready private installations precede optional donors without extra collection",
  { skip: process.platform === "win32" },
  (t) => {
    const { f, anchor } = publishedWrapperFixture(t);
    const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
    assert.equal(existsSync(cache), false);
    const absent = f.runFrozen(anchor, undefined, [], lifetime);
    succeeded(absent);
    assert.equal(existsSync(cache), false, "optional discovery created a private namespace");
    rmSync(join(anchor, "node_modules"), { recursive: true });
    rmSync(join(f.root, "automatic-attempts"));
    rmSync(join(f.root, "roster-attempts"));
    const fd = openSync(anchor, "r");
    try {
      f.env.OPENCLAW_PR_TOOLING_ROOT = f.repo;
      succeeded(f.runFrozen(anchor, fd, [floor, floor], lifetime));
      delete f.env.OPENCLAW_PR_TOOLING_ROOT;
      const entry = realpathSync(join(anchor, "node_modules/tsx"));
      rmSync(join(f.root, "exported"));
      rmSync(join(f.root, "installed"));
      const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
      try {
        for (const scenario of ["deferred", "already-collected", "pending", "holder", "ledger"]) {
          const target =
            scenario === "holder"
              ? anchor
              : join(f.root, `openclaw-pr-anchor-v3.${process.pid}.${scenario}`);
          if (target === anchor) {
            rmSync(join(anchor, "node_modules"), { recursive: true });
          } else {
            mkdirSync(target, { mode: 0o700 });
            writeFileSync(join(target, "package.json"), readFileSync(join(f.repo, "package.json")));
          }
          delete f.env.OPENCLAW_PR_DEFER_CACHE_COLLECTION;
          delete f.env.PR_TEST_PENDING_COLLECTION;
          if (scenario === "deferred") {
            f.env.OPENCLAW_PR_DEFER_CACHE_COLLECTION = "1";
          }
          if (scenario === "pending") {
            f.env.PR_TEST_PENDING_COLLECTION = "1";
          }
          f.env.PR_TEST_COUNT_CACHE_LOCKS = "1";
          const previous =
            scenario === "holder"
              ? db
                  .prepare("SELECT anchor_uid AS value FROM holds WHERE anchor_path = ?")
                  .get(anchor).value
              : scenario === "ledger"
                ? db.prepare("SELECT cache_ino AS value FROM owner").get().value
                : undefined;
          if (scenario === "holder") {
            db.prepare("UPDATE holds SET anchor_uid = ? WHERE anchor_path = ?").run(
              String(process.getuid() === 0 ? 1 : 0),
              anchor,
            );
          }
          if (scenario === "ledger") {
            db.prepare("UPDATE owner SET cache_ino = '0'").run();
          }
          const targetFd = openSync(target, "r");
          try {
            const result = f.runFrozen(target, targetFd, [], lifetime);
            if (previous !== undefined) {
              assert.equal(result.status, 1, result.stderr);
              assert.match(
                result.stderr,
                /PR dependency (?:hold identity changed|ledger owner differs)/,
              );
              assert.equal(existsSync(join(target, "node_modules")), false);
            } else {
              succeeded(result);
              assert.equal(realpathSync(join(target, "node_modules/tsx")), entry);
            }
            assert.equal(readFileSync(join(f.root, "cache-locks"), "utf8"), "lock\n");
            for (const name of ["automatic-attempts", "roster-attempts", "exported", "installed"]) {
              assert.equal(existsSync(join(f.root, name)), false, name);
            }
          } finally {
            closeSync(targetFd);
            if (scenario === "holder") {
              db.prepare("UPDATE holds SET anchor_uid = ? WHERE anchor_path = ?").run(
                previous,
                anchor,
              );
            }
            if (scenario === "ledger") {
              db.prepare("UPDATE owner SET cache_ino = ?").run(previous);
            }
            rmSync(join(f.root, "cache-locks"), { force: true });
          }
        }
      } finally {
        db.close();
      }
    } finally {
      closeSync(fd);
    }
  },
);

test(
  "published wrapper lookup preserves older Git, selected helpers and unavailable rosters",
  { skip: process.platform === "win32" },
  (t) => {
    for (const older of ["git", "helper", "roster", "roster-timeout", "budget"]) {
      const { f, published, anchor } = publishedWrapperFixture(t);
      if (older === "git") {
        f.env.PR_TEST_OLD_GIT = "1";
      } else if (older === "helper") {
        const selected = join(f.root, "older-materializer.mjs");
        writeFileSync(selected, readFileSync(owner, "utf8") + "\n");
        f.env.PR_TEST_SELECTED_MATERIALIZER = selected;
      } else if (older === "roster") {
        f.env.PR_TEST_ROSTER_ERROR = "1";
      } else if (older === "roster-timeout") {
        f.env.PR_TEST_ROSTER_TIMEOUT = "1";
      } else {
        f.env.PR_TEST_NEAR_BUDGET = "1";
      }
      const fd = openSync(anchor, "r");
      try {
        succeeded(f.runFrozen(anchor, fd, [floor, floor], lifetime), older);
        assert.notEqual(
          realpathSync(join(anchor, "node_modules/tsx")),
          realpathSync(join(published, "node_modules/tsx")),
        );
        assert.equal(existsSync(join(f.root, "automatic-attempts")), false);
        assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
      } finally {
        closeSync(fd);
      }
    }
  },
);

test(
  "published wrapper capability launch failures stop before installation",
  { skip: process.platform === "win32" },
  (t) => {
    for (const failure of ["ENOENT", "ETIMEDOUT", "signal"]) {
      const { f, anchor } = publishedWrapperFixture(t);
      f.env.PR_TEST_CAPABILITY_FAILURE = failure;
      const fd = openSync(anchor, "r");
      try {
        const result = f.runFrozen(anchor, fd, [], lifetime);
        assert.equal(result.status, 1);
        assert.match(
          result.stderr,
          /fixture capability launch failed|capability check was terminated/,
        );
        for (const name of ["automatic-attempts", "exported", "installed"]) {
          assert.equal(existsSync(join(f.root, name)), false);
        }
        assert.equal(existsSync(join(anchor, "node_modules")), false);
      } finally {
        closeSync(fd);
      }
    }
  },
);

test(
  "published wrapper tries later slots only after write-free dependency drift",
  { skip: process.platform === "win32" },
  (t) => {
    for (const refusal of [
      "drift",
      "hard",
      "historical",
      "destination",
      "budget",
      "signal",
      "timeout",
      "partial-timeout",
    ]) {
      const { f, published, anchor } = publishedWrapperFixture(t);
      const next = published + "-1";
      fs.cpSync(published, next, { recursive: true });
      rmSync(join(next, "node_modules/tsx"));
      symlinkSync(join(next, "node_modules/.pnpm/tsx"), join(next, "node_modules/tsx"), "dir");
      const admin = join(f.repo, ".git/worktrees", next.split("/").at(-1));
      mkdirSync(admin);
      writeFileSync(join(admin, "gitdir"), join(next, ".git") + "\n");
      writeFileSync(join(next, ".git"), "gitdir: " + admin + "\n");
      writeFileSync(join(published, "node_modules/tsx/package.json"), '{"version":"0.0.0"}');
      f.env.PR_TEST_DONOR_REFUSAL = refusal;
      const fd = openSync(anchor, "r");
      try {
        const result = f.runFrozen(
          anchor,
          fd,
          refusal === "budget" ? [floor, floor] : [],
          lifetime,
        );
        if (refusal === "drift") {
          succeeded(result);
          assert.equal(
            realpathSync(join(anchor, "node_modules/tsx")),
            realpathSync(join(next, "node_modules/tsx")),
          );
        } else if (refusal === "budget") {
          succeeded(result);
          assert.match(result.stderr, /Using frozen scripts\/pr dependency installation/);
        } else {
          assert.equal(result.status, 1);
          assert.match(
            result.stderr,
            /Dependency (?:materialization failed|destination changed)|fixture materializer timeout/,
          );
          if (refusal === "partial-timeout") {
            assert.deepEqual(readdirSync(join(anchor, "node_modules")), ["sentinel"]);
          }
        }
        assert.deepEqual(
          readFileSync(join(f.root, "automatic-attempts"), "utf8").trim().split("\n"),
          (refusal === "drift" ? [published, next] : [published]).map((path) =>
            join(path, "node_modules"),
          ),
        );
        assert.equal(existsSync(join(f.root, "exported")), refusal === "budget");
        assert.equal(existsSync(join(f.root, "installed")), refusal === "budget");
      } finally {
        closeSync(fd);
      }
    }
  },
);

test(
  "published wrapper lookup skips absent or nonregular source locks without hiding Git failures",
  { skip: process.platform === "win32" },
  (t) => {
    for (const entry of [
      "missing",
      "symlink",
      "tree",
      "git-error",
      "missing-object",
      "metadata-timeout",
      "read-timeout",
    ]) {
      const { f, published, anchor } = publishedWrapperFixture(t);
      f.env.PR_TEST_LOCK_ENTRY = entry;
      const failedGit =
        entry === "git-error" || entry === "missing-object" || entry.endsWith("-timeout");
      const before = identity(published);
      const fd = openSync(anchor, "r");
      try {
        const result = f.runFrozen(anchor, fd, failedGit ? [] : [floor - 1], lifetime);
        assert.equal(result.status, 1);
        assert.match(
          result.stderr,
          failedGit
            ? /fixture lock (?:metadata failed|object missing|timeout)/
            : /Insufficient disk space/,
        );
        assert.doesNotMatch(result.stderr, /ineligible lock/);
        assert.equal(existsSync(join(f.root, "exported")), false);
        assert.equal(existsSync(join(f.root, "installed")), false);
        assert.equal(existsSync(join(anchor, "node_modules")), false);
        assert.deepEqual(identity(published), before);
      } finally {
        closeSync(fd);
      }
    }
  },
);

test(
  "published wrapper reuse preserves explicit selectors and inherited projections",
  { skip: process.platform === "win32" },
  (t) => {
    for (const scenario of [
      "environment-empty",
      "configured-empty",
      "explicit-stale",
      "inherited",
    ]) {
      const { f, published, anchor } = publishedWrapperFixture(t);
      if (scenario === "environment-empty") {
        f.env.OPENCLAW_PR_TOOLING_ROOT = "";
      }
      if (scenario === "configured-empty") {
        f.env.PR_TEST_CONFIGURED_EMPTY = "1";
      }
      if (scenario === "explicit-stale") {
        f.env.OPENCLAW_PR_TOOLING_ROOT = f.repo;
      }
      if (scenario === "inherited") {
        mkdirSync(join(anchor, "node_modules"));
        symlinkSync(join(published, "node_modules/tsx"), join(anchor, "node_modules/tsx"), "dir");
        writeFileSync(join(published, ".openclaw-shared-tooling"), "");
      }
      const fd = openSync(anchor, "r");
      try {
        const result = f.runFrozen(
          anchor,
          fd,
          scenario === "inherited" ? [] : [floor, floor],
          lifetime,
        );
        succeeded(result, scenario);
        assert.equal(existsSync(join(f.root, "installed")), scenario !== "inherited");
        assert.equal(
          realpathSync(join(anchor, "node_modules/tsx")) ===
            realpathSync(join(published, "node_modules/tsx")),
          scenario === "inherited",
        );
      } finally {
        closeSync(fd);
      }
    }
  },
);

test(
  "published tooling lookup rejects unqualified native worktrees without effects",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    rmSync(join(f.repo, ".git"), { recursive: true });
    const git = (cwd, args) => {
      if (args.includes("ls-files")) {
        assert.equal(args[0], "--no-lazy-fetch");
      }
      return f.run("git", ["--no-lazy-fetch", "-C", cwd, ...args]);
    };
    for (const args of [
      ["init", "-q"],
      ["config", "user.name", "Fixture"],
      ["config", "user.email", "fixture@example.invalid"],
      ["config", "core.hooksPath", "/dev/null"],
      ["add", "package.json", "pnpm-lock.yaml"],
      ["-c", "commit.gpgSign=false", "commit", "-qm", "fixture"],
    ]) {
      succeeded(git(f.repo, args));
    }
    const digest = (value) => createHash("sha256").update(value).digest("hex");
    const name = "shared-pr-tooling-" + digest(`${f.repo}\0${lock}`).slice(0, 16);
    const published = join(f.root, name);
    succeeded(git(f.repo, ["worktree", "add", "--detach", published, "HEAD"]));
    const marker = join(published, ".openclaw-shared-tooling");
    const modules = join(published, "node_modules");
    mkdirSync(join(modules, ".pnpm"), { recursive: true });
    writeFileSync(join(modules, ".pnpm/lock.yaml"), lock);
    const receipt = {
      version: 1,
      key: name,
      sourceLock: digest(lock),
      installedLock: digest(lock),
      runtime: {
        platform: process.platform,
        arch: process.arch,
        modules: process.versions.modules,
        node: process.version,
      },
    };
    const reset = () => writeFileSync(marker, JSON.stringify(receipt));
    reset();
    const { findPublishedTooling } = await import(pathToFileURL(owner));
    const lookup = (sourceLock = lock, workspaces = []) =>
      findPublishedTooling({ canonical: f.repo, sourceLock, workspaces, git });
    assert.equal(lookup(), published);
    const unavailable = () => {
      throw new Error("fixture roster unavailable");
    };
    assert.equal(
      findPublishedTooling({ canonical: f.repo, sourceLock: lock, git: unavailable }),
      undefined,
    );
    assert.throws(
      () => findPublishedTooling({ canonical: f.repo, git: unavailable }),
      /fixture roster unavailable/,
    );
    assert.equal(
      findPublishedTooling({
        canonical: f.repo,
        sourceLock: lock,
        deadline: 0n,
        git: () => assert.fail("expired discovery"),
      }),
      undefined,
    );
    const originalClock = process.hrtime.bigint;
    let clock = 100n,
      attempts = 0;
    process.hrtime.bigint = () => clock;
    try {
      assert.equal(
        findPublishedTooling({
          canonical: f.repo,
          sourceLock: lock,
          deadline: 1000n,
          git: (cwd, args) =>
            args[0] === "worktree"
              ? { status: 0, stdout: `worktree ${published}\0worktree ${published}\0` }
              : git(cwd, args),
          matches: () => {
            attempts++;
            clock = 1001n;
            return false;
          },
        }),
        undefined,
      );
      assert.equal(attempts, 1);
    } finally {
      process.hrtime.bigint = originalClock;
    }
    assert.throws(
      () =>
        findPublishedTooling({
          canonical: f.repo,
          sourceLock: lock,
          git,
          matches: () => {
            throw new Error("fixture preflight hold refusal");
          },
        }),
      /fixture preflight hold refusal/,
    );
    const unrelated = join(f.root, "shared-pr-tooling-0000000000000000");
    const originalStat = fs.lstatSync;
    let unrelatedReads = 0;
    fs.lstatSync = (path, ...args) => {
      if (String(path).startsWith(unrelated)) {
        unrelatedReads++;
      }
      return originalStat(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(
        findPublishedTooling({
          canonical: f.repo,
          sourceLock: lock,
          git: (cwd, args) =>
            args[0] === "worktree" && args[1] === "list"
              ? { status: 0, stdout: `worktree ${unrelated}\0worktree ${published}\0` }
              : git(cwd, args),
        }),
        published,
      );
      assert.equal(unrelatedReads, 0);
    } finally {
      fs.lstatSync = originalStat;
      syncBuiltinESMExports();
    }
    for (const sourceLock of [
      "",
      "\uFEFF" + lock,
      lock.replaceAll("\n", "\r\n"),
      "---\n" + lock,
      "---\n---\n" + lock,
      "settings: {}\n---\n" + lock,
      "---\nsettings: {}\n---\n",
      "---\nsettings: {}\n---\n" + lock + "---\nother: {}\n",
    ]) {
      assert.equal(
        findPublishedTooling({
          canonical: f.repo,
          sourceLock,
          git: () => assert.fail("Noncanonical source must stop before donor discovery"),
        }),
        undefined,
      );
    }
    const before = identity(published);
    const twoDocuments = "---\nsettings: {}\n---\n" + lock;
    writeFileSync(join(published, "pnpm-lock.yaml"), twoDocuments);
    writeFileSync(marker, JSON.stringify({ ...receipt, sourceLock: digest(twoDocuments) }));
    assert.equal(lookup(twoDocuments), published);
    assert.equal(lookup(Buffer.from(twoDocuments)), published);
    const mismatchedSource = "lockfileVersion: '10.0'\n";
    writeFileSync(join(published, "pnpm-lock.yaml"), mismatchedSource);
    writeFileSync(marker, JSON.stringify({ ...receipt, sourceLock: digest(mismatchedSource) }));
    assert.equal(lookup(mismatchedSource), undefined);
    writeFileSync(join(published, "pnpm-lock.yaml"), lock);
    reset();
    const secondLink = join(published, "marker-hardlink");
    fs.linkSync(marker, secondLink);
    assert.equal(lookup(), undefined);
    rmSync(secondLink);
    const admin = git(published, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
    const back = join(admin, "gitdir");
    const originalBack = readFileSync(back);
    writeFileSync(back, join(f.repo, ".git") + "\n");
    assert.equal(lookup(), undefined);
    writeFileSync(back, originalBack);
    for (const changed of [
      "",
      "{}",
      JSON.stringify({ ...receipt, key: "shared-pr-tooling-0000000000000000" }),
      JSON.stringify({ ...receipt, sourceLock: digest("other") }),
      JSON.stringify({ ...receipt, installedLock: digest("other") }),
      ...["platform", "arch", "modules", "node"].map((field) =>
        JSON.stringify({ ...receipt, runtime: { ...receipt.runtime, [field]: "other" } }),
      ),
    ]) {
      writeFileSync(marker, changed);
      assert.equal(lookup(), undefined);
    }
    reset();
    writeFileSync(join(modules, ".pnpm/lock.yaml"), "other");
    assert.equal(lookup(), undefined);
    writeFileSync(join(modules, ".pnpm/lock.yaml"), lock);
    writeFileSync(join(published, "pnpm-lock.yaml"), "other");
    assert.equal(lookup(), undefined);
    writeFileSync(join(published, "pnpm-lock.yaml"), lock);
    succeeded(git(published, ["config", "core.sparseCheckout", "true"]));
    assert.equal(lookup(), undefined);
    succeeded(git(published, ["config", "core.sparseCheckout", "false"]));
    succeeded(git(published, ["add", ".openclaw-shared-tooling"]));
    assert.equal(lookup(), undefined);
    succeeded(git(published, ["-c", "commit.gpgSign=false", "commit", "-qm", "tracked marker"]));
    succeeded(git(published, ["rm", "--cached", ".openclaw-shared-tooling"]));
    assert.equal(lookup(), undefined);
    succeeded(git(published, ["reset", "--mixed", "HEAD~"]));
    const markerBlob = git(published, [
      "hash-object",
      "-w",
      ".openclaw-shared-tooling",
    ]).stdout.trim();
    succeeded(
      git(published, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${markerBlob},.OPENCLAW-SHARED-TOOLING`,
      ]),
    );
    assert.equal(lookup(), undefined);
    succeeded(git(published, ["reset", "-q", "HEAD", "--", ".OPENCLAW-SHARED-TOOLING"]));
    const saved = join(published, "saved-marker");
    renameSync(marker, saved);
    symlinkSync(saved, marker);
    assert.equal(lookup(), undefined);
    rmSync(marker);
    renameSync(saved, marker);
    mkdirSync(join(modules, "@fixture"));
    symlinkSync(f.repo, join(modules, "@fixture/escape"), "dir");
    assert.equal(lookup(), undefined);
    rmSync(join(modules, "@fixture/escape"));
    const workspace = join(published, "packages/local");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "@fixture/local" }));
    symlinkSync(workspace, join(modules, "@fixture/local"), "dir");
    assert.equal(lookup(), undefined);
    assert.equal(lookup(lock, ["@fixture/local"]), published);
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "tsx" }));
    assert.equal(lookup(lock, ["@fixture/local"]), undefined);
    rmSync(join(modules, "@fixture/local"));
    symlinkSync(workspace, join(modules, "tsx"), "dir");
    assert.equal(lookup(lock, ["@fixture/local"]), undefined);
    rmSync(join(modules, "tsx"));
    symlinkSync(f.repo, join(modules, "escape"), "dir");
    assert.equal(lookup(), undefined);
    rmSync(join(modules, "escape"));
    const markdown = join(published, "packages/markdown-core/node_modules");
    mkdirSync(markdown, { recursive: true });
    symlinkSync(f.repo, join(markdown, "escape"), "dir");
    assert.equal(lookup(), undefined);
    rmSync(join(markdown, "escape"));
    assert.equal(lookup(), published);
    const savedModules = join(published, "saved-modules");
    renameSync(modules, savedModules);
    symlinkSync(savedModules, modules, "dir");
    assert.equal(lookup(), undefined);
    rmSync(modules);
    renameSync(savedModules, modules);
    const savedRoot = join(f.root, "saved-worktree");
    renameSync(published, savedRoot);
    symlinkSync(savedRoot, published, "dir");
    assert.equal(lookup(), undefined);
    rmSync(published);
    renameSync(savedRoot, published);
    assert.equal(
      findPublishedTooling({
        canonical: f.repo,
        sourceLock: lock,
        git: () => ({ status: 0, stdout: "", stderr: "" }),
      }),
      undefined,
    );
    writeFileSync(marker, "");
    fs.chmodSync(marker, 0o664);
    assert.equal(
      findPublishedTooling({ canonical: f.repo, key: published, matches: () => true, git }),
      published,
    );
    assert.deepEqual(identity(published), before);
    assert.equal(existsSync(join(f.root, "installed")), false);
    assert.equal(existsSync(join(f.root, "exported")), false);
  },
);

test(
  "selected materializer bounds automatic package closure before writing pins",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const modules = join(f.root, "published/node_modules");
    const store = join(modules, ".pnpm");
    const targets = new Map();
    const moduleRoots = new Map();
    const pins = ["tsx", "zod", "minimatch", "yaml"];
    for (const name of [...pins, "@fixture/shared"]) {
      const packageModules = join(store, name.replace("/", "+") + "@1.0.0/node_modules");
      const target = join(packageModules, name);
      mkdirSync(join(target, "lib"), { recursive: true });
      writeFileSync(join(target, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
      writeFileSync(join(target, "lib/index.js"), "export default 1;\n");
      targets.set(name, target);
      moduleRoots.set(name, packageModules);
      if (pins.includes(name)) {
        symlinkSync(target, join(modules, name), "dir");
      }
    }
    const tsx = targets.get("tsx");
    const tsxModules = moduleRoots.get("tsx");
    const manifest = join(tsx, "package.json");
    const packageData = {
      name: "tsx",
      version: "1.0.0",
      dependencies: { "@fixture/shared": "1.0.0", zod: "1.0.0", "node:fs": "*" },
      peerDependencies: { "absent-peer": "*" },
      optionalDependencies: { "absent-optional": "*" },
    };
    writeFileSync(manifest, JSON.stringify(packageData));
    writeFileSync(
      join(targets.get("@fixture/shared"), "package.json"),
      JSON.stringify({
        name: "@fixture/shared",
        version: "1.0.0",
        dependencies: { tsx: "1.0.0" },
      }),
    );
    mkdirSync(join(tsxModules, "@fixture"));
    symlinkSync(targets.get("@fixture/shared"), join(tsxModules, "@fixture/shared"), "dir");
    symlinkSync(tsx, join(moduleRoots.get("@fixture/shared"), "tsx"), "dir");
    mkdirSync(join(tsxModules, ".bin"));
    symlinkSync(join(tsx, "lib/index.js"), join(tsxModules, ".bin/tsx"));
    mkdirSync(join(tsx, "node_modules"));
    symlinkSync(targets.get("zod"), join(tsx, "node_modules/zod"), "dir");
    symlinkSync(".", join(tsx, "self"), "dir");
    symlinkSync("lib/index.js", join(tsx, "entry.js"));
    const external = join(f.root, "external");
    mkdirSync(external);
    writeFileSync(join(external, "package.json"), '{"version":"1.0.0"}');
    writeFileSync(join(external, "index.js"), "export default 2;\n");
    const hidden = join(store, "node_modules");
    mkdirSync(join(hidden, "@fixture"), { recursive: true });
    mkdirSync(join(hidden, ".bin"));
    symlinkSync(tsx, join(hidden, "tsx"), "dir");
    symlinkSync(join(tsx, "lib/index.js"), join(hidden, ".bin/tsx"));
    const unrelated = join(store, "unrelated@1.0.0/node_modules/unrelated");
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, "package.json"), '{"name":"unrelated"}');
    writeFileSync(join(unrelated, "index.js"), "throw new Error('fixture must not execute');\n");
    // Hidden aliases are checked without walking unrelated package contents.
    symlinkSync(external, join(unrelated, "unvisited"), "dir");
    symlinkSync(unrelated, join(hidden, "unrelated"), "dir");
    const workspace = join(f.root, "published/extensions/fixture");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "package.json"), '{"name":"@fixture/workspace"}');
    writeFileSync(join(workspace, "index.js"), "throw new Error('fixture must not execute');\n");
    symlinkSync(workspace, join(hidden, "@fixture/workspace"), "dir");
    const importerLock =
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  extensions/fixture: {}\n  ui:\n    dependencies: {}\npackages:\n";
    writeFileSync(join(store, "lock.yaml"), importerLock);
    let sequence = 0;
    const run = (strict = true, preload = "", deadline = "", cwd = f.repo) => {
      const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.closure-${sequence++}`);
      mkdirSync(anchor, { mode: 0o700 });
      const destination = join(anchor, "node_modules");
      const result = f.run(
        process.execPath,
        [
          ...(preload ? ["--import", preload] : []),
          owner,
          modules,
          destination,
          ...(strict ? ["--published-tooling"] : []),
          ...(deadline ? [deadline] : []),
        ],
        { cwd },
      );
      return { result, destination };
    };
    const good = run();
    succeeded(good.result);
    assert.deepEqual(readdirSync(good.destination).toSorted(), pins.toSorted());
    for (const name of pins) {
      assert.equal(realpathSync(join(good.destination, name)), targets.get(name));
    }
    for (const name of pins) {
      const path = join(targets.get(name), "package.json");
      const bytes = readFileSync(path);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(bytes), name: "different-package" }));
      try {
        const wrongPin = run();
        assert.equal(wrongPin.result.status, 78, wrongPin.result.stderr);
        assert.equal(existsSync(wrongPin.destination), false);
        succeeded(run(false).result);
      } finally {
        writeFileSync(path, bytes);
      }
    }
    const nestedManifest = join(targets.get("@fixture/shared"), "package.json");
    const nestedBytes = readFileSync(nestedManifest);
    writeFileSync(
      nestedManifest,
      JSON.stringify({ ...JSON.parse(nestedBytes), name: "aliased-package" }),
    );
    succeeded(run().result);
    writeFileSync(nestedManifest, nestedBytes);
    const ordinary = join(tsx, "lib/direct-leaf.js");
    writeFileSync(ordinary, "throw new Error('fixture must not execute');\n");
    const ordinaryBytes = readFileSync(ordinary);
    const privateFile = join(f.root, ".cache/openclaw/pr-dependencies/legacy/file.js");
    mkdirSync(resolve(privateFile, ".."), { recursive: true });
    writeFileSync(privateFile, "throw new Error('fixture must not execute');\n");
    for (const scenario of [
      "regular",
      "parent-dev",
      "parent-ino",
      "parent-ctimeMs",
      "parent-uid",
      "parent-mode",
      "parent-path",
      "child-mode",
      "child-dev",
      "child-uid",
      "nested-mode",
      "link-swap",
      "private-swap",
      "budget",
    ]) {
      const instrument =
        "data:text/javascript," +
        encodeURIComponent(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const scenario = ${JSON.stringify(scenario)};
const child = ${JSON.stringify(ordinary)};
const parent = ${JSON.stringify(join(tsx, "lib"))};
const lstat = fs.lstatSync, native = fs.realpathSync.native, read = fs.readFileSync, open = fs.opendirSync;
let finished = false, scoped = false, injected = false, opened = 0, closed = 0, direct = 0, resolved = 0, bins = 0;
fs.lstatSync = (path, ...args) => {
  const stat = lstat(path, ...args);
  if (scenario === 'nested-mode' && scoped && path === ${JSON.stringify(workspace)}) {
    assert.equal(opened - closed, 2, 'nested injection requires two open handles');
    injected = true;
    stat.mode |= 0o020;
  }
  if (path === parent && finished && scenario.startsWith('parent-')) {
    const key = scenario.slice('parent-'.length);
    if (key !== 'path') stat[key] += key === 'mode' ? 0o100 : 1;
  }
  if (path === child) {
    direct++;
    if (scenario === 'regular') stat.size = 1024 ** 4;
    if (scenario === 'child-mode') stat.mode |= 0o020;
    if (scenario === 'child-dev') stat.dev++;
    if (scenario === 'child-uid') stat.uid++;
  }
  return stat;
};
fs.realpathSync.native = (path, ...args) => {
  if (path === child) {
    resolved++;
    assert.notEqual(scenario, 'regular', 'ordinary file used native realpath');
  }
  if (String(path).includes('/.bin/')) bins++;
  if (path === parent && finished && scenario === 'parent-path') return ${JSON.stringify(external)};
  return native(path, ...args);
};
fs.readFileSync = (path, ...args) => {
  assert.notEqual(path, child, 'ordinary file contents read');
  return read(path, ...args);
};
fs.opendirSync = (path, ...args) => {
  const handle = open(path, ...args);
  opened++;
  if (path === ${JSON.stringify(join(hidden, "@fixture"))}) scoped = true;
  return {
    path: ${JSON.stringify(external)},
    readSync() {
      const entry = handle.readSync();
      if (path === parent && entry?.name === 'direct-leaf.js') {
        if (scenario.endsWith('-swap')) {
          fs.unlinkSync(child);
          fs.symlinkSync(scenario === 'private-swap' ? ${JSON.stringify(privateFile)} : ${JSON.stringify(join(external, "index.js"))}, child);
        }
        if (scenario === 'budget') Object.defineProperty(globalThis, 'performance', {value:{now:() => Infinity}});
      }
      return entry;
    },
    closeSync() {
      handle.closeSync();
      closed++;
      if (path === ${JSON.stringify(join(hidden, "@fixture"))}) scoped = false;
      if (path === parent) finished = true;
    },
  };
};
syncBuiltinESMExports();
process.on('exit', () => {
  assert.equal(opened, closed, 'directory iterator leaked');
  if (scenario === 'nested-mode') assert.equal(injected, true);
  if (scenario === 'regular') {
    assert.ok(direct > 0);
    assert.equal(resolved, 0);
    assert.ok(bins > 0, 'bin links skipped full checks');
  }
  console.error('directory-handles-closed=' + closed);
});
`);
      try {
        const checked = run(true, instrument);
        assert.match(checked.result.stderr, /directory-handles-closed=[1-9]\d*/);
        if (scenario === "regular") {
          succeeded(checked.result);
        } else {
          assert.equal(
            checked.result.status,
            scenario === "private-swap" ? 1 : 78,
            checked.result.stderr,
          );
          assert.equal(existsSync(checked.destination), false);
          if (scenario === "private-swap") {
            assert.match(checked.result.stderr, /Legacy private PR dependency caches/);
          }
        }
      } finally {
        if (scenario.endsWith("-swap")) {
          rmSync(ordinary);
          writeFileSync(ordinary, ordinaryBytes);
        }
      }
    }
    const mutations = [
      [join(tsx, "package.json"), join(external, "package.json")],
      [join(tsx, "lib/index.js"), join(external, "index.js")],
      [join(tsx, "escaped-directory"), external],
      [join(tsx, "node_modules/zod"), external],
      [join(tsxModules, "@fixture/shared"), external],
      [join(tsxModules, ".bin/tsx"), join(external, "index.js")],
      [join(targets.get("@fixture/shared"), "nested-escape"), external],
      [join(tsx, "broken"), join(external, "missing")],
      [join(tsx, "whole-store"), store],
      [join(hidden, "unrelated"), external],
      [join(hidden, "broken"), join(external, "missing")],
      [join(hidden, "@fixture/workspace"), external],
      [join(hidden, "@fixture/broken"), join(external, "missing")],
      [join(hidden, ".bin/tsx"), join(external, "index.js")],
      [join(hidden, ".bin/broken"), join(external, "missing")],
      [join(workspace, "package.json"), join(external, "package.json")],
    ];
    for (const [path, target] of mutations) {
      const backup = path + ".fixture-original";
      const existed = Boolean(lstatSync(path, { throwIfNoEntry: false }));
      if (existed) {
        renameSync(path, backup);
      }
      symlinkSync(target, path);
      try {
        const { result, destination } = run();
        assert.equal(result.status, 78, result.stderr);
        assert.equal(existsSync(destination), false);
      } finally {
        rmSync(path);
        if (existed) {
          renameSync(backup, path);
        }
      }
    }
    for (const name of ["@fixture/workspace", "unrelated", "yaml", "missing-required"]) {
      writeFileSync(
        manifest,
        JSON.stringify({
          ...packageData,
          dependencies: { ...packageData.dependencies, [name]: "*" },
        }),
      );
      const rejected = run();
      assert.equal(rejected.result.status, 78, rejected.result.stderr);
      assert.equal(existsSync(rejected.destination), false);
    }
    for (const field of ["peerDependencies", "optionalDependencies"]) {
      writeFileSync(
        manifest,
        JSON.stringify({ ...packageData, [field]: { "@fixture/workspace": "*" } }),
      );
      const rejected = run();
      assert.equal(rejected.result.status, 78, rejected.result.stderr);
      assert.equal(existsSync(rejected.destination), false);
    }
    writeFileSync(manifest, JSON.stringify(packageData));
    const localFallback = join(tsxModules, "unrelated");
    const localPackage = join(store, "local-unrelated/node_modules/unrelated");
    mkdirSync(localPackage, { recursive: true });
    writeFileSync(join(localPackage, "package.json"), '{"name":"unrelated"}');
    symlinkSync(localPackage, localFallback, "dir");
    writeFileSync(
      manifest,
      JSON.stringify({
        ...packageData,
        dependencies: { ...packageData.dependencies, unrelated: "*" },
      }),
    );
    const fallthrough = run();
    assert.equal(fallthrough.result.status, 78, fallthrough.result.stderr);
    assert.equal(existsSync(fallthrough.destination), false);
    for (const exports of [{ import: "./entry.mjs" }, { "./subpath": "./entry.mjs" }]) {
      writeFileSync(
        join(localPackage, "package.json"),
        JSON.stringify({ name: "unrelated", exports }),
      );
      writeFileSync(
        join(localPackage, "entry.mjs"),
        "throw new Error('fixture must not execute');\n",
      );
      succeeded(run().result);
    }
    writeFileSync(
      join(localPackage, "package.json"),
      '{"name":"unrelated","main":"entry.mjs","type":"module"}',
    );
    const duplicateEscape = run();
    assert.equal(duplicateEscape.result.status, 78, duplicateEscape.result.stderr);
    assert.equal(existsSync(duplicateEscape.destination), false);
    rmSync(join(unrelated, "unvisited"));
    succeeded(run().result);
    writeFileSync(join(localPackage, "package.json"), '{"name":"unrelated","main":"missing.cjs"}');
    succeeded(run().result);
    writeFileSync(join(localPackage, "package.json"), '{"name":"unrelated","main":"../other.js"}');
    writeFileSync(join(tsxModules, "other.js"), "throw new Error('fixture must not execute');\n");
    const escapedEntry = run();
    assert.equal(escapedEntry.result.status, 78, escapedEntry.result.stderr);
    assert.equal(existsSync(escapedEntry.destination), false);
    writeFileSync(join(localPackage, "package.json"), '{"name":"unrelated"}');
    rmSync(join(hidden, "unrelated"));
    succeeded(run().result);
    symlinkSync(unrelated, join(hidden, "unrelated"), "dir");
    rmSync(localFallback);
    symlinkSync(localPackage, join(tsxModules, "@fixture/workspace"), "dir");
    writeFileSync(
      manifest,
      JSON.stringify({
        ...packageData,
        dependencies: { ...packageData.dependencies, "@fixture/workspace": "*" },
      }),
    );
    const workspaceFallthrough = run();
    assert.equal(workspaceFallthrough.result.status, 78, workspaceFallthrough.result.stderr);
    assert.equal(existsSync(workspaceFallthrough.destination), false);
    writeFileSync(
      join(localPackage, "package.json"),
      '{"name":"@fixture/workspace","main":"entry.mjs"}',
    );
    writeFileSync(join(workspace, "feature.js"), "throw new Error('fixture must not execute');\n");
    const resolveProof = (blocked) =>
      f.run(process.execPath, [
        "--input-type=module",
        "-e",
        `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(join(tsx, "package.json"))});
assert.equal(require.resolve('@fixture/workspace'), ${JSON.stringify(join(localPackage, "entry.mjs"))});
${blocked ? "assert.throws(() => require.resolve('@fixture/workspace/feature'), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});" : `assert.equal(require.resolve('@fixture/workspace/feature'), ${JSON.stringify(join(workspace, "feature.js"))});`}
`,
      ]);
    succeeded(resolveProof(false));
    const subpathFallback = run();
    assert.equal(subpathFallback.result.status, 78, subpathFallback.result.stderr);
    assert.equal(existsSync(subpathFallback.destination), false);
    writeFileSync(
      join(localPackage, "package.json"),
      '{"name":"@fixture/workspace","exports":{".":"./entry.mjs"}}',
    );
    succeeded(resolveProof(true));
    succeeded(run().result);
    rmSync(join(tsxModules, "@fixture/workspace"));
    writeFileSync(manifest, JSON.stringify(packageData));
    const expired = run(true, "", "1");
    assert.equal(expired.result.status, 78, expired.result.stderr);
    assert.equal(existsSync(expired.destination), false);
    const prewrite = run(
      true,
      "data:text/javascript," +
        encodeURIComponent(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
process.hrtime.bigint = () => 0n;
let reads = 0;
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const value = read(path, ...args);
  if (path === ${JSON.stringify(join(targets.get("yaml"), "package.json"))} && ++reads === 2) process.hrtime.bigint = () => 2n;
  return value;
};
syncBuiltinESMExports();
`),
      "1",
    );
    assert.equal(prewrite.result.status, 78, prewrite.result.stderr);
    assert.match(prewrite.result.stderr, /Published dependency check budget exhausted/);
    assert.equal(existsSync(prewrite.destination), false);
    const unsupported = run(
      true,
      "data:text/javascript," +
        encodeURIComponent("import { Module } from 'node:module'; Module._findPath = undefined;"),
    );
    assert.equal(unsupported.result.status, 78, unsupported.result.stderr);
    assert.equal(existsSync(unsupported.destination), false);
    for (const content of [
      importerLock.replace("  extensions/fixture: {}\n", ""),
      importerLock.replace("extensions/fixture", "'extensions/fixture'"),
    ]) {
      writeFileSync(join(store, "lock.yaml"), content);
      const rejected = run();
      assert.equal(rejected.result.status, 78, rejected.result.stderr);
      assert.equal(existsSync(rejected.destination), false);
    }
    writeFileSync(join(store, "lock.yaml"), importerLock);
    writeFileSync(join(workspace, "package.json"), '{"name":"different-workspace"}');
    const wrongName = run();
    assert.equal(wrongName.result.status, 78, wrongName.result.stderr);
    assert.equal(existsSync(wrongName.destination), false);
    writeFileSync(join(workspace, "package.json"), '{"name":"@fixture/workspace"}');
    // Outside lookup checks may stat exact candidates, never inspect their contents.
    f.env.NODE_PATH = external;
    const outsideRoots = [join(f.root, "node_modules"), external];
    const relativeRoot = join(f.repo, "relative-lookups");
    const outsideGuard =
      "data:text/javascript," +
      encodeURIComponent(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Module, syncBuiltinESMExports } from 'node:module';
import { isAbsolute } from 'node:path';
const roots = ${JSON.stringify([...outsideRoots, relativeRoot])};
const outside = path => roots.some(root => String(path) === root || String(path).startsWith(root + '/'));
const names = ['tsx', '@fixture/shared', 'zod', 'node:fs', 'absent-peer', 'absent-optional', 'outside-fixture'];
const allowed = new Set(roots.flatMap(root => names.flatMap(name => ['', '.js', '.json', '.node'].map(ext => root + '/' + name + ext))));
const lstat = fs.lstatSync;
let relativeLookups = 0;
fs.lstatSync = (path, ...args) => {
  if (typeof path === 'string' && !isAbsolute(path)) relativeLookups++;
  if (outside(path)) assert.ok(allowed.has(String(path)), 'non-exact outside metadata lookup');
  return lstat(path, ...args);
};
for (const key of ['openSync', 'readFileSync', 'opendirSync', 'readdirSync', 'readlinkSync', 'statSync']) {
  const original = fs[key];
  fs[key] = (path, ...args) => {
    assert.ok(!outside(path), 'outside contents inspected with ' + key);
    return original(path, ...args);
  };
}
const realpath = fs.realpathSync;
fs.realpathSync = Object.assign((path, ...args) => {
  assert.ok(!outside(path), 'outside path resolved');
  return realpath(path, ...args);
}, {native:(path, ...args) => {
  assert.ok(!outside(path), 'outside path natively resolved');
  return realpath.native(path, ...args);
}});
const find = Module._findPath;
Module._findPath = (name, paths, ...args) => {
  assert.ok(paths.every(path => !outside(path)), 'outside package resolution attempted');
  return find(name, paths, ...args);
};
syncBuiltinESMExports();
process.on('exit', () => console.error('relative-lookups=' + relativeLookups));
`);
    succeeded(run(true, outsideGuard).result);
    const outsideLocal = join(store, "outside-local/node_modules/outside-fixture");
    mkdirSync(outsideLocal, { recursive: true });
    const outsideManifest = join(outsideLocal, "package.json");
    writeFileSync(outsideManifest, '{"name":"outside-fixture"}');
    writeFileSync(
      join(outsideLocal, "feature.js"),
      "throw new Error('fixture must not execute');\n",
    );
    symlinkSync(outsideLocal, join(tsxModules, "outside-fixture"), "dir");
    writeFileSync(
      manifest,
      JSON.stringify({
        ...packageData,
        dependencies: { ...packageData.dependencies, "outside-fixture": "*" },
      }),
    );
    succeeded(run(true, outsideGuard).result);
    const runtimeOnly = join(relativeRoot, "outside-fixture");
    const materializerCwd = join(f.root, "materializer-cwd");
    mkdirSync(runtimeOnly, { recursive: true });
    mkdirSync(materializerCwd);
    writeFileSync(
      join(runtimeOnly, "feature.js"),
      "throw new Error('outside fixture must not execute');\n",
    );
    const sharedBeforeRelative = readFileSync(nestedManifest);
    const manifestBeforeRelative = readFileSync(manifest);
    writeFileSync(nestedManifest, '{"name":"@fixture/shared","version":"1.0.0"}');
    writeFileSync(
      manifest,
      '{"name":"tsx","version":"1.0.0","dependencies":{"outside-fixture":"*"}}',
    );
    f.env.NODE_PATH = "relative-lookups";
    const relative = run(true, outsideGuard, "", materializerCwd);
    assert.deepEqual(
      {
        status: relative.result.status,
        pins: existsSync(relative.destination) ? readdirSync(relative.destination).toSorted() : [],
      },
      { status: 78, pins: [] },
      relative.result.stderr,
    );
    assert.match(relative.result.stderr, /relative-lookups=0/);
    writeFileSync(
      outsideManifest,
      '{"name":"outside-fixture","exports":{"./feature":"./feature.js"}}',
    );
    const barrier = run(true, outsideGuard, "", materializerCwd);
    succeeded(barrier.result);
    assert.match(barrier.result.stderr, /relative-lookups=0/);
    writeFileSync(outsideManifest, '{"name":"outside-fixture"}');
    writeFileSync(nestedManifest, sharedBeforeRelative);
    writeFileSync(manifest, manifestBeforeRelative);
    f.env.NODE_PATH = external;
    for (const lookup of outsideRoots) {
      mkdirSync(lookup, { recursive: true });
      for (const extension of ["", ".js", ".json", ".node"]) {
        const collision = join(lookup, "outside-fixture" + extension);
        if (extension) {
          writeFileSync(collision, "throw new Error('outside fixture must not execute');\n");
        } else {
          mkdirSync(collision);
          writeFileSync(
            join(collision, "feature.js"),
            "throw new Error('outside fixture must not execute');\n",
          );
        }
        const rejected = run(true, outsideGuard);
        assert.equal(rejected.result.status, 78, rejected.result.stderr);
        assert.equal(existsSync(rejected.destination), false);
        // A local bare entry still permits directory subpath fallback, but not a
        // later bare extension file. A non-null exports boundary stops both.
        writeFileSync(
          join(outsideLocal, "index.js"),
          "throw new Error('fixture must not execute');\n",
        );
        const handled = run(true, outsideGuard);
        if (extension) {
          succeeded(handled.result);
        } else {
          assert.equal(handled.result.status, 78, handled.result.stderr);
          assert.equal(existsSync(handled.destination), false);
        }
        writeFileSync(
          outsideManifest,
          '{"name":"outside-fixture","exports":{"./feature":"./feature.js"}}',
        );
        succeeded(run(true, outsideGuard).result);
        writeFileSync(outsideManifest, '{"name":"outside-fixture"}');
        rmSync(join(outsideLocal, "index.js"));
        rmSync(collision, { recursive: true });
      }
    }
    rmSync(join(tsxModules, "outside-fixture"));
    writeFileSync(manifest, JSON.stringify(packageData));
    delete f.env.NODE_PATH;
    const privateTarget = join(f.root, ".cache/openclaw/pr-dependencies/legacy");
    mkdirSync(privateTarget, { recursive: true });
    symlinkSync(privateTarget, join(tsx, "private"), "dir");
    const privateResult = run();
    assert.equal(privateResult.result.status, 1, privateResult.result.stderr);
    assert.match(privateResult.result.stderr, /Legacy private PR dependency caches/);
    assert.equal(existsSync(privateResult.destination), false);
    rmSync(join(tsx, "private"));
    symlinkSync(privateTarget, join(hidden, "private"), "dir");
    const privateHidden = run();
    assert.equal(privateHidden.result.status, 1, privateHidden.result.stderr);
    assert.match(privateHidden.result.stderr, /Legacy private PR dependency caches/);
    assert.equal(existsSync(privateHidden.destination), false);
    rmSync(join(hidden, "private"));
    const preload =
      "data:text/javascript," +
      encodeURIComponent(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
let clock = 0, entries = 0;
Object.defineProperty(globalThis, 'performance', {value:{now:() => clock += 3000}});
fs.opendirSync = () => ({readSync:() => { entries++; return {name:'tsx', isSymbolicLink:() => false}; }, closeSync() {}});
syncBuiltinESMExports();
process.on('exit', () => console.error('bounded-entries=' + entries));
`);
    const bounded = run(true, preload);
    assert.equal(bounded.result.status, 78);
    assert.match(bounded.result.stderr, /bounded-entries=1/);
    assert.equal(existsSync(bounded.destination), false);
    const race = run(
      true,
      "data:text/javascript," +
        encodeURIComponent(`
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const mkdir = fs.mkdirSync;
fs.mkdirSync = (path, options) => {
  if (path === process.argv[3]) {
    mkdir(path);
    fs.writeFileSync(join(path, 'sentinel'), 'competing destination');
  }
  return mkdir(path, options);
};
syncBuiltinESMExports();
`),
    );
    assert.equal(race.result.status, 1);
    assert.deepEqual(readdirSync(race.destination), ["sentinel"]);
    const before = identity(good.destination);
    const existing = f.run(process.execPath, [
      owner,
      modules,
      good.destination,
      "--published-tooling",
    ]);
    assert.equal(existing.status, 1);
    assert.deepEqual(identity(good.destination), before);
    rmSync(join(modules, "tsx"));
    symlinkSync(external, join(modules, "tsx"), "dir");
    const legacy = run(false);
    succeeded(legacy.result);
    assert.equal(realpathSync(join(legacy.destination, "tsx")), external);
    succeeded(f.run(process.execPath, [owner, modules, good.destination]));
    assert.equal(realpathSync(join(good.destination, "tsx")), tsx);
  },
);

test(
  "selected materializer verifies root and Markdown pin identities",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const modules = join(f.root, "published/node_modules");
    const rootPins = [
      "tsx",
      "zod",
      "minimatch",
      "yaml",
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
      "p-map",
      "partial-json",
      "semver",
      "string-width",
      "tsdown",
      "tslog",
      "typebox",
      "typescript",
      "undici",
      "ws",
    ];
    const markdownPins = [
      "mdast-util-from-markdown",
      "mdast-util-gfm-table",
      "micromark",
      "micromark-extension-gfm-table",
    ];
    const markdownModules = join(f.root, "published/packages/markdown-core/node_modules");
    const targets = new Map();
    for (const name of [...rootPins, ...markdownPins]) {
      const target = join(modules, ".pnpm", name.replace("/", "+"), "node_modules", name);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
      const link = join(markdownPins.includes(name) ? markdownModules : modules, name);
      mkdirSync(resolve(link, ".."), { recursive: true });
      symlinkSync(target, link, "dir");
      targets.set(name, target);
    }
    let sequence = 0;
    for (const wrong of [undefined, "tsx", "mdast-util-from-markdown"]) {
      const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.names-${sequence++}`);
      mkdirSync(join(anchor, "packages/markdown-core"), { recursive: true });
      for (const [path, names] of [
        ["package.json", rootPins],
        ["packages/markdown-core/package.json", markdownPins],
      ]) {
        writeFileSync(
          join(anchor, path),
          JSON.stringify({
            dependencies: Object.fromEntries(names.map((name) => [name, "1.0.0"])),
          }),
        );
      }
      const destination = join(anchor, "node_modules");
      if (wrong) {
        writeFileSync(
          join(targets.get(wrong), "package.json"),
          '{"name":"different-package","version":"1.0.0"}',
        );
      }
      try {
        const result = f.run(process.execPath, [
          owner,
          modules,
          destination,
          "--published-tooling",
        ]);
        if (wrong) {
          assert.equal(result.status, 78, result.stderr);
          assert.equal(existsSync(destination), false);
          succeeded(f.run(process.execPath, [owner, modules, destination]));
        } else {
          succeeded(result);
        }
        for (const name of targets.keys()) {
          assert.equal(realpathSync(join(destination, name)), targets.get(name));
        }
      } finally {
        if (wrong) {
          writeFileSync(
            join(targets.get(wrong), "package.json"),
            JSON.stringify({ name: wrong, version: "1.0.0" }),
          );
        }
      }
    }
  },
);

for (const phase of ["export", "discovery"]) {
  test(
    `frozen installs reuse a competing publication during ${phase} even below the install floor`,
    { skip: process.platform === "win32" },
    (t) => {
      const f = fixture(t);
      const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
      const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.consumer`);
      const publisher = join(f.root, "publish.mjs");
      writeFileSync(
        publisher,
        `import assert from "node:assert/strict";
import cp, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
const mkdir = fs.mkdirSync;
const publish = () => {
  assert.ok(!fs.existsSync(${JSON.stringify(join(cache, ".metadata-lock"))}));
  const [, , owner, repo, , revision, helper] = process.argv;
  const other = join(process.env.HOME, "openclaw-pr-anchor-v3." + process.pid + ".publisher");
  mkdir(other, { mode: 0o700 });
  fs.copyFileSync(join(repo, "package.json"), join(other, "package.json"));
  const fd = fs.openSync(other, "r");
  try {
    const published = spawnSync(process.execPath, [
      "--import", ${JSON.stringify(f.preload([floor, floor]))}, "--input-type=module", "-",
      owner, repo, join(other, "node_modules"), revision, helper, ...process.argv.slice(7),
    ], {
      input: ${JSON.stringify(bootstrap)}, encoding: "utf8", timeout: 10_000,
      stdio: ["pipe", "pipe", "pipe", ...Array(6).fill("ignore"), fd],
    });
    assert.equal(published.status, 0, published.stderr);
    assert.match(published.stderr, /Installing frozen scripts\\/pr dependencies/);
  } finally {
    fs.closeSync(fd);
  }
};
if (${JSON.stringify(phase)} === 'export') {
  fs.mkdirSync = (path, ...args) => {
    const result = mkdir(path, ...args);
    if (path.endsWith('/.pr-bin')) publish();
    return result;
  };
} else {
  const spawn = cp.spawnSync;
  let fired = false;
  cp.spawnSync = (command, args, options) => {
    if (!fired && args[2] === 'worktree' && args[3] === 'list') {
      fired = true;
      assert.ok(!fs.existsSync(${JSON.stringify(cache)}));
      publish();
    }
    return spawn(command, args, options);
  };
}
syncBuiltinESMExports();`,
      );
      mkdirSync(anchor, { mode: 0o700 });
      writeFileSync(join(anchor, "package.json"), readFileSync(join(f.repo, "package.json")));
      const fd = openSync(anchor, "r");
      try {
        const result = f.runFrozen(anchor, fd, [floor, floor - 1], lifetime, publisher);
        succeeded(result);
        measured(result, phase === "export" ? [floor] : []);
        assert.doesNotMatch(result.stderr, /Installing frozen/);
        assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
        assert.equal(
          readFileSync(join(f.root, "exported"), "utf8"),
          "export\n".repeat(phase === "export" ? 2 : 1),
        );
        assert.equal(existsSync(join(f.root, "automatic-attempts")), false);
        const entries = readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
        assert.equal(entries.length, 1);
        assert.equal(
          readdirSync(cache).some((name) => name.startsWith("install-")),
          false,
        );
        const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
        try {
          const holds = db
            .prepare("SELECT anchor_path FROM holds WHERE entry_key = ?")
            .all(entries[0]);
          assert.equal(holds.length, 2);
          assert.ok(holds.some((row) => row.anchor_path === anchor));
          for (const row of holds) {
            assert.equal(
              realpathSync(join(row.anchor_path, "node_modules/tsx")),
              join(cache, entries[0], "node_modules/tsx"),
            );
          }
        } finally {
          db.close();
        }
      } finally {
        closeSync(fd);
      }
    },
  );
}

test(
  "frozen installs check capacity around export while reuse stays probe-free",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.capacity`);
    mkdirSync(anchor, { mode: 0o700 });
    writeFileSync(join(anchor, "package.json"), readFileSync(join(f.repo, "package.json")));
    const fd = openSync(anchor, "r");
    const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
    const run = (readings, helper = lifetime) =>
      measured(f.runFrozen(anchor, fd, readings, helper), readings);
    try {
      for (const readings of [[floor - 1], [floor, floor - 1]]) {
        const result = run(readings);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(
          result.stderr,
          /dependency installation.*(?:space|capacity)|(?:space|capacity).*dependency installation/i,
        );
        assert.equal(existsSync(join(f.root, "installed")), false);
        assert.equal(
          readdirSync(cache).some((name) => /^(?:install-|[a-f0-9]{64}$)/.test(name)),
          false,
        );
      }
      const older = join(f.root, "older-helper/scripts/pr-lib");
      mkdirSync(older, { recursive: true });
      for (const name of ["cache-lifetime-process.py", "git-invocation.mjs"]) {
        symlinkSync(resolve("scripts/pr-lib", name), join(older, name));
      }
      const olderLifetime = join(older, "cache-lifetime.mjs");
      const unrecorded = join(cache, "install-1-unrecorded");
      const marker = join(unrecorded, "retain");
      const lifetimeSource = readFileSync(lifetime, "utf8");
      assert.ok(lifetimeSource.includes("export function collectAndHoldDependencyCache("));
      writeFileSync(
        olderLifetime,
        lifetimeSource
          .replace(
            "export function collectAndHoldDependencyCache(",
            "function collectAndHoldDependencyCache(",
          )
          .replace(
            "export function sweepDependencyCaches() {",
            `export function sweepDependencyCaches() {
  if (deferCacheCollection !== "1" && existsSync(${JSON.stringify(unrecorded)})) {
    rmSync(${JSON.stringify(unrecorded)}, {recursive: true});
  }`,
          ),
      );
      const source = readFileSync(owner, "utf8");
      assert.ok(source.includes("export function assertDependencyInstallSpace("));
      writeFileSync(
        join(older, "materialize-dependencies.mjs"),
        source.replace(
          "export function assertDependencyInstallSpace(",
          "function assertDependencyInstallSpace(",
        ),
      );
      for (const readings of [[floor - 1], [floor, floor - 1], ["error"], [floor, "invalid"]]) {
        const refused = run(readings, olderLifetime);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /disk space for dependency installation/);
        assert.equal(existsSync(join(f.root, "installed")), false);
        assert.equal(
          readdirSync(cache).some((name) => /^(?:install-|[a-f0-9]{64}$)/.test(name)),
          false,
        );
      }
      renameSync(cache, join(f.root, "failed-capacity-probes"));
      succeeded(run([floor, floor], olderLifetime), "cold install with older helpers");
      const entries = readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
      assert.equal(entries.length, 1);
      rmSync(join(anchor, "node_modules"), { recursive: true });
      const requested = join(cache, entries[0]);
      const original = join(f.root, "existing-install");
      renameSync(requested, original);
      mkdirSync(requested, { mode: 0o700 });
      writeFileSync(join(requested, "unexpected"), "retain");
      const retained = [original, requested].map(identity);
      const mismatch = run([], olderLifetime);
      assert.equal(mismatch.status, 1);
      assert.match(
        mismatch.stderr,
        /PR dependency installation ledger differs; retain installation/,
      );
      assert.ok(mismatch.stderr.includes("authenticated helper at " + bootstrapRevision));
      assert.match(mismatch.stderr, /origin\/main.*safe replay.*fresh invocation/);
      assert.match(mismatch.stderr, /matching installed OPENCLAW_PR_TOOLING_ROOT/);
      assert.deepEqual([original, requested].map(identity), retained);
      assert.equal(readFileSync(join(requested, "unexpected"), "utf8"), "retain");
      renameSync(requested, join(f.root, "retained-replacement"));
      renameSync(original, requested);
      const hit = run([], olderLifetime);
      succeeded(hit, "cache or donor hit");
      assert.match(hit.stderr, /Skipping PR dependency cache collection: authenticated helper/);
      assert.match(hit.stderr, /capacity-probes=0/);
      const seedUnrecorded = () => {
        mkdirSync(unrecorded, { mode: 0o700 });
        writeFileSync(marker, "retain");
      };
      seedUnrecorded();
      succeeded(f.run(process.execPath, [olderLifetime, "collect"]));
      assert.equal(existsSync(marker), false);
      seedUnrecorded();
      const projected = run([], olderLifetime);
      succeeded(projected, "existing projection");
      assert.equal(readFileSync(marker, "utf8"), "retain");
      assert.match(projected.stderr, /Skipping PR dependency cache collection/);
      assert.match(projected.stderr, /capacity-probes=0/);
      rmSync(join(anchor, "node_modules"), { recursive: true });
      const donor = join(f.repo, "node_modules");
      mkdirSync(donor);
      const installed = run([], olderLifetime);
      succeeded(installed, "installed donor");
      assert.equal(readFileSync(marker, "utf8"), "retain");
      assert.match(installed.stderr, /Skipping PR dependency cache collection/);
      rmSync(donor, { recursive: true });
      assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
      const api = await import(pathToFileURL(lifetime));
      const before = identity(requested);
      const retired = [];
      api.withDependencyCacheLock(cache, () => {
        const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
        try {
          db.prepare("DELETE FROM holds WHERE entry_key = ?").run(entries[0]);
          db.prepare("UPDATE installations SET settled = 1, last_used = 10").run();
          for (let index = 0; index < 4; index++) {
            const entry = join(cache, key(100 + index));
            mkdirSync(entry, { mode: 0o700 });
            db.prepare("INSERT INTO installations VALUES (?, ?, ?, ?, ?, 1, ?)").run(
              key(100 + index),
              ...identity(entry),
              index + 11,
            );
          }
          db.prepare("UPDATE owner SET sequence = 14 WHERE id = 1").run();
          for (let index = 0; index < 5; index++) {
            const path = join(cache, `retired-${index}`);
            mkdirSync(path, { mode: 0o700 });
            retired.push(path);
            db.prepare(
              "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
            ).run(path, key(200 + index), ...identity(path));
          }
        } finally {
          db.close();
        }
      });
      const standalone = (body, env = {}) =>
        f.run(
          "/bin/bash",
          [
            "-c",
            `set -eu
${functions}
requested_subcommand=ls
canonical_repo_root="$1"
${body}`,
            "fixture",
            f.repo,
            olderLifetime,
            resolve("."),
          ],
          { env: { ...f.env, ...env } },
        );
      const inherited = standalone(`pr_collect_dependencies "$2"
pr_collect_dependencies "$2"
node "$2" collect`);
      succeeded(inherited);
      assert.equal(inherited.stderr.match(/Skipping PR dependency cache collection/g)?.length, 1);
      assert.equal(readFileSync(marker, "utf8"), "retain");
      for (const value of ["", "0"]) {
        const badFlag = standalone('pr_collect_dependencies "$2"', {
          OPENCLAW_PR_DEFER_CACHE_COLLECTION: value,
        });
        assert.equal(badFlag.status, 2);
        assert.match(badFlag.stderr, /must be 1 or unset/);
      }
      for (const subcommand of ["ls", "worktree-recovery-plan"]) {
        const unknown = standalone(
          `requested_subcommand=${subcommand}
pr_collect_dependencies "$2" handoff "" present`,
          { OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" },
        );
        assert.notEqual(unknown.status, 0);
        assert.match(unknown.stderr, /cannot verify.*deferral/i);
      }
      const retainedHandoff = `pr_bootstrap_revision="${bootstrapRevision}"
pr_prepare_dependency_handoff "$2" "${f.revision}" bootstrap`;
      const unqualified = `pr_bootstrap_root="\${2%/scripts/pr-lib/cache-lifetime.mjs}"
${retainedHandoff}`;
      const unsafe = standalone(unqualified, { OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" });
      assert.equal(unsafe.status, 1);
      assert.match(unsafe.stderr, /cannot verify.*deferral/i);
      assert.match(unsafe.stderr, /Keep the workflow binding.*qualified origin\/main/);
      writeFileSync(olderLifetime, "process.exit(0);\n");
      const silent = standalone(unqualified);
      assert.equal(silent.status, 1);
      assert.match(silent.stderr, /cannot verify.*collection policy/i);
      const anchored = `pr_bootstrap_root="$3"
${retainedHandoff}`;
      assert.equal(standalone(anchored, { OPENCLAW_PR_DEFER_CACHE_COLLECTION: "0" }).status, 2);
      const deferred = standalone(`${anchored}
test "$OPENCLAW_PR_DEFER_CACHE_COLLECTION" = 1
test -z "\${OPENCLAW_PR_CACHE_COLLECTION_PID:-}"
node "$3/scripts/pr-lib/cache-lifetime.mjs" collect
/bin/bash -euc 'test "$OPENCLAW_PR_DEFER_CACHE_COLLECTION" = 1; node "$1" collect' child "$3/scripts/pr-lib/cache-lifetime.mjs"`);
      succeeded(deferred, "pre-deferral workflow with a qualified bootstrap");
      assert.match(deferred.stderr, /Skipping PR dependency cache collection: retained workflow/);
      assert.equal(retired.filter(existsSync).length, retired.length);
      const unverified = standalone('pr_collect_dependencies "$2" handoff "" ""');
      assert.notEqual(unverified.status, 0);
      assert.match(unverified.stderr, /cannot verify selected.*helper/i);
      const incomplete = standalone('pr_collect_dependencies "$2" handoff "" present');
      assert.notEqual(incomplete.status, 0);
      assert.match(incomplete.stderr, /cannot verify.*collection policy/i);
      assert.equal(readFileSync(marker, "utf8"), "retain");
      const runBootstrap = (readings, expected = readings, blockedRetired = "") =>
        measured(
          f.run(
            "/bin/bash",
            [
              "-c",
              `${functions}
pr_verify_bootstrap() { return 0; }
pr_prepare_cache_owner() { pr_cache_owner_root="$pr_bootstrap_root"; }
requested_subcommand=review-checkout
canonical_repo_root="$1"
pr_bootstrap_root="$2"
pr_exporter_command=(bash -p)
pr_exporter_path=scripts/pr-lib/export-tree.sh
anchor="$HOME/openclaw-pr-anchor-v3.$$.wrapper"
mkdir -m 700 "$anchor"
cp "$1/package.json" "$anchor/package.json"
exec 9< "$anchor"
pr_materialize_dependencies "$3" "$anchor/node_modules" "$4" || exit "$?"
pr_collect_dependencies "$2/scripts/pr-lib/cache-lifetime.mjs"
`,
              "fixture",
              f.repo,
              resolve("."),
              owner,
              f.revision,
            ],
            {
              env: {
                ...f.env,
                OPENCLAW_PR_GIT: "/usr/bin/git",
                NODE_OPTIONS: "--import=" + f.preload(readings, false, blockedRetired),
              },
            },
          ),
          expected,
        );
      const result = runBootstrap([floor - 1], []);
      succeeded(result, "requested frozen reuse under collection pressure");
      assert.deepEqual(identity(requested), before);
      assert.equal(retired.filter(existsSync).length, 1, "one four-retirement sweep per Bash PID");
      assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
      const oldOnly = join(requested, "old-install-only");
      writeFileSync(oldOnly, "old installation");
      const detached = join(cache, "retired-a");
      api.withDependencyCacheLock(cache, () => {
        const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
        try {
          db.prepare("DELETE FROM holds WHERE entry_key = ?").run(entries[0]);
          db.prepare("DELETE FROM installations WHERE key = ?").run(entries[0]);
          for (let index = 5; index < 8; index++) {
            const path = join(cache, `retired-${index}`);
            mkdirSync(path, { mode: 0o700 });
            retired.push(path);
            db.prepare(
              "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
            ).run(path, key(200 + index), ...identity(path));
          }
        } finally {
          db.close();
        }
      });
      const blocked = runBootstrap([], [], retired[4]);
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /installation ledger differs; retain installation/);
      assert.match(blocked.stderr, /Warning:.*fixture retirement denied/);
      assert.deepEqual(
        readFileSync(join(f.root, "retire-attempts"), "utf8").trim().split("\n"),
        retired.slice(4),
      );
      assert.equal(existsSync(retired[4]), true);
      assert.equal(
        retired.filter(existsSync).length,
        1,
        "one failed retirement must not block the other three selected paths",
      );
      assert.deepEqual(identity(requested), before);
      assert.equal(existsSync(oldOnly), true);
      assert.equal(existsSync(detached), false);
      assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
      const invalid = join(cache, "retired-f");
      mkdirSync(invalid, { mode: 0o700 });
      api.withDependencyCacheLock(cache, () => {
        const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
        try {
          db.prepare(
            "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
          ).run(invalid, key(300), ...before);
        } finally {
          db.close();
        }
      });
      const partial = runBootstrap([], [], retired[4]);
      assert.equal(partial.status, 1);
      assert.match(partial.stderr, /Warning:.*transition identity changed/);
      assert.match(partial.stderr, /Warning:.*fixture retirement denied/);
      assert.match(partial.stderr, /installation ledger differs; retain installation/);
      assert.equal(existsSync(invalid), true);
      const competitor = join(cache, `install-${process.pid}-active`);
      mkdirSync(competitor, { mode: 0o700 });
      api.withDependencyCacheLock(cache, (cacheLock) => {
        const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
        try {
          db.prepare("DELETE FROM dependency_transitions WHERE path = ?").run(invalid);
          const fifth = join(cache, key(104));
          mkdirSync(fifth, { mode: 0o700 });
          db.prepare("INSERT INTO installations VALUES (?, ?, ?, ?, ?, 1, 15)").run(
            key(104),
            ...identity(fifth),
          );
          db.prepare("UPDATE owner SET sequence = 15 WHERE id = 1").run();
          const transition = db.prepare(
            "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
          );
          for (let index = 8; index < 10; index++) {
            const path = join(cache, `retired-${index}`);
            mkdirSync(path, { mode: 0o700 });
            retired.push(path);
            transition.run(path, key(200 + index), ...identity(path));
          }
          transition.run(detached, entries[0], ...identity(fifth));
          assert.throws(
            () => api.collectUnusedDependencyCaches(cacheLock, requested),
            /transition identity changed/,
          );
          assert.deepEqual(identity(requested), before);
          db.prepare("DELETE FROM dependency_transitions WHERE path = ?").run(detached);
          transition.run(detached, entries[0], ...before);
          db.prepare(
            "INSERT INTO dependency_transitions VALUES (?, ?, 'install', ?, ?, ?, ?, ?, ?, ?)",
          ).run(
            competitor,
            entries[0],
            anchor,
            ...identity(anchor).slice(0, 2),
            ...identity(competitor),
          );
        } finally {
          db.close();
        }
      });
      succeeded(runBootstrap([floor, floor]), "same-key interrupted detach recovery");
      assert.equal(existsSync(competitor), true);
      assert.deepEqual(retired.filter(existsSync), [retired[9]]);
      assert.equal(existsSync(join(cache, key(100))), false);
      assert.equal(existsSync(join(cache, key(101))), true);
      assert.equal(existsSync(oldOnly), false);
      assert.equal(existsSync(detached), false);
      assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\ninstall\n");
    } finally {
      closeSync(fd);
    }
  },
);

function seedInstallations(cache, db, start = 0, end = 5) {
  for (let index = start; index < end; index++) {
    const entry = join(cache, key(index));
    mkdirSync(entry, { mode: 0o700 });
    db.prepare("INSERT INTO installations VALUES (?, ?, ?, ?, ?, 1, ?)").run(
      key(index),
      ...identity(entry),
      index + 1,
    );
  }
}

async function replayFixture(t, f = fixture(t), entryKey = key(0)) {
  const api = await import(pathToFileURL(lifetime));
  const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
  api.withDependencyCacheLock(cache, () => {});
  const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
  t.after(() => db.close());
  const requested = join(cache, entryKey);
  const transitions = db.prepare("SELECT kind FROM dependency_transitions ORDER BY kind");
  const kinds = () => transitions.all().map((row) => row.kind);
  const stdio = ["pipe", "pipe", "pipe", ...Array(4).fill("ignore")];
  const run = (role, body, lifetimePath, lifetimeFd) => {
    const path = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.${role}`);
    mkdirSync(path, { mode: 0o700, recursive: true });
    const anchorFd = openSync(path, "r");
    try {
      return f.run(process.execPath, ["--input-type=module", "-", cache, requested, path], {
        input: `import * as api from ${JSON.stringify(pathToFileURL(lifetime).href)};
const [cache, entry, path] = process.argv.slice(2);
const anchor = api.claimCreatedAnchor(path, process.ppid);
${body}`,
        env: lifetimePath ? { ...f.env, OPENCLAW_PR_LIFETIME_FILE: lifetimePath } : f.env,
        stdio: [...stdio, lifetimeFd ?? "ignore", "ignore", anchorFd],
      });
    } finally {
      closeSync(anchorFd);
    }
  };
  const stage = (suffix, beforeMkdir = false) => {
    const lease = join(cache, `lifetime-${process.pid}-${suffix}`);
    const fd = openSync(lease, "wx+", 0o600);
    let open = true;
    const release = () => {
      if (open) {
        closeSync(fd);
        open = false;
      }
    };
    t.after(release);
    succeeded(
      f.run(
        "python3",
        ["-I", "-B", "-S", resolve("scripts/pr-lib/cache-lifetime-process.py"), "shared", "7"],
        { stdio: [...stdio, fd] },
      ),
    );
    const create =
      "api.withDependencyCacheLock(cache, lock => api.stageDependencyCache(lock, entry, anchor))";
    const body = beforeMkdir
      ? `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
const mkdir = fs.mkdirSync;
const failure = new Error("interrupted before stage mkdir");
fs.mkdirSync = (name, ...args) => {
  if (name.startsWith(cache + "/install-")) {
    process.stdout.write(name);
    throw failure;
  }
  return mkdir(name, ...args);
};
syncBuiltinESMExports();
assert.throws(() => ${create}, error => error === failure);`
      : `process.stdout.write(${create});`;
    const result = run(`publisher-${suffix}`, body, lease, fd);
    succeeded(result);
    const path = result.stdout;
    if (beforeMkdir) {
      assert.equal(existsSync(path), false);
      const record = db
        .prepare("SELECT dev, ino, uid, mode FROM dependency_transitions WHERE path = ?")
        .get(path);
      assert.deepEqual(Object.values(record), [null, null, null, null]);
      return { path, release };
    }
    assert.ok(path.startsWith(cache + "/install-") && realpathSync(path) === path);
    const publish = () =>
      succeeded(
        run(
          `publisher-${suffix}`,
          `api.withDependencyCacheLock(cache, lock => api.publishDependencyCache(lock, ${JSON.stringify(path)}, entry, anchor));`,
          lease,
          fd,
        ),
      );
    const nestedStage = () => {
      const nested = run(`nested-${suffix}`, `process.stdout.write(${create});`, lease, fd);
      succeeded(nested);
      return nested.stdout;
    };
    return { path, release, publish, nestedStage };
  };
  const miss = (role, remaining = [], target = requested) => {
    const result = run(
      role,
      `if (api.collectAndHoldDependencyCache(cache, ${JSON.stringify(target)}, anchor)) throw new Error("unexpected hit");`,
    );
    succeeded(result);
    assert.doesNotMatch(result.stderr, /Warning:/);
    assert.equal(existsSync(requested), false);
    assert.deepEqual(kinds(), remaining);
  };
  const collect = () => {
    const result = f.run(process.execPath, [lifetime, "collect"]);
    succeeded(result);
    assert.doesNotMatch(result.stderr, /Warning:/);
  };
  const interruptDetach = (original) => {
    original.publish();
    original.release();
    collect();
    seedInstallations(cache, db, 1);
    api.withDependencyCacheLock(cache, () => {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("DELETE FROM installations WHERE key = ? AND settled = 1").run(key(0));
      db.prepare(
        "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
      ).run(join(cache, "retired-a"), key(0), ...identity(requested));
      db.exec("COMMIT");
    });
  };
  return { api, cache, db, requested, kinds, stage, run, miss, collect, interruptDetach };
}

test(
  "cache owner freezes one main-qualified closure independently of the retained bootstrap",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const repo = join(f.root, "qualified-owner");
    mkdirSync(join(repo, "scripts/pr-lib"), { recursive: true });
    const git = (...args) => {
      const result = f.run("/usr/bin/git", ["--no-lazy-fetch", "-C", repo, ...args], {
        env: {
          ...f.env,
          GIT_AUTHOR_NAME: "Fixture",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        },
      });
      succeeded(result);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", "/dev/null");
    git("remote", "add", "origin", "https://github.com/fixture/repo.git");
    for (const name of ["cache-lifetime.mjs", "cache-lifetime-process.py"]) {
      writeFileSync(
        join(repo, "scripts/pr-lib", name),
        readFileSync(resolve("scripts/pr-lib", name)),
      );
    }
    git("add", ".");
    git("commit", "-m", "fixture: retained source");
    const old = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "qualified owner\n");
    git("add", ".");
    git("commit", "-m", "fixture: qualified owner");
    const selected = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", selected);
    writeFileSync(join(repo, "README.md"), "later owner\n");
    git("add", ".");
    git("commit", "-m", "fixture: later source");
    const later = git("rev-parse", "HEAD");
    const batch = wrapper.slice(
      wrapper.indexOf("pr_batch_wrapper_git() {"),
      wrapper.indexOf('\nPR_WORKFLOW_PR=""'),
    );
    const prepare = wrapper.slice(
      wrapper.indexOf('pr_cache_owner_root=""'),
      wrapper.indexOf("\npr_retire_created_anchor()"),
    );
    assert.ok(batch.startsWith("pr_batch_wrapper_git() {"));
    assert.ok(prepare.includes("pr_prepare_cache_owner() {"));
    const result = f.run("/bin/bash", [
      "-euc",
      `
${batch}
${prepare}
GIT_EXEC=/usr/bin/git
canonical_repo_root="$1"
pr_bootstrap_anchor="$HOME/openclaw-pr-anchor-v3.$$.qualification"
mkdir -m 700 "$pr_bootstrap_anchor"
exec 9< "$pr_bootstrap_anchor"
pr_bootstrap_root="$2"
pr_exporter_path=scripts/pr-lib/export-tree.sh
pr_exporter_command=(/bin/bash -p)
pr_bootstrap_revision="$3"
pr_prepare_cache_owner
first=$(cat "$pr_cache_owner_root/source.json")
test "$pr_cache_owner_revision" = "$4"
test "$pr_bootstrap_revision" = "$3"
"$GIT_EXEC" --no-lazy-fetch -C "$1" update-ref refs/remotes/origin/main "$5"
pr_prepare_cache_owner
test "$pr_cache_owner_revision" = "$4"
test "$(cat "$pr_cache_owner_root/source.json")" = "$first"
printf '\n# altered\n' >> "$pr_cache_owner_root/scripts/pr-lib/cache-lifetime-process.py"
if pr_prepare_cache_owner; then echo 'accepted altered helper' >&2; exit 99; fi
`,
      "fixture",
      repo,
      resolve("."),
      old,
      selected,
      later,
    ]);
    succeeded(result);
    assert.match(result.stderr, /Anchor bytes differ/);
  },
);

test(
  "selected retirement reads only a bounded stable regular plan",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const fifo = join(f.root, "plan-fifo");
    succeeded(f.run("mkfifo", [fifo]));
    const directory = join(f.root, "plan-directory");
    mkdirSync(directory);
    const regular = join(f.root, "plan.json");
    writeFileSync(regular, "{}");
    const alias = join(f.root, "plan-alias");
    symlinkSync(regular, alias);
    const oversized = join(f.root, "plan-large");
    writeFileSync(oversized, Buffer.alloc(1024 ** 2 + 1));
    const empty = join(f.root, "plan-empty");
    writeFileSync(empty, "");
    for (const path of [fifo, directory, alias, oversized, empty, regular]) {
      const result = f.run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { retireDependencyCache } from ${JSON.stringify(pathToFileURL(lifetime).href)};
let reads = 0;
const read = fs.readSync;
fs.readSync = (...args) => { reads++; return read(...args); };
syncBuiltinESMExports();
try { retireDependencyCache(${JSON.stringify(path)}, "0".repeat(64), 1000); throw new Error("accepted plan"); }
catch (error) {
  if (error.retirement?.reason !== ${JSON.stringify(path === regular ? "plan-seal-differs" : "preimage-changed")}) throw error;
}
if (${JSON.stringify(path !== regular)} && reads !== 0) throw new Error("read refused plan bytes");
`,
        ],
        { timeout: 2000, killSignal: "SIGKILL" },
      );
      succeeded(result, basename(path));
      assert.equal(existsSync(join(f.root, ".cache")), false);
    }
    for (const change of ["replacement", "growth", "truncation"]) {
      writeFileSync(regular, "{}");
      const result = f.run(process.execPath, [
        "--input-type=module",
        "-e",
        `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { retireDependencyCache } from ${JSON.stringify(pathToFileURL(lifetime).href)};
const path = ${JSON.stringify(regular)}, change = ${JSON.stringify(change)};
const open = fs.openSync, close = fs.closeSync, read = fs.readSync;
let opened, closed = false, reads = 0;
fs.openSync = (value, ...args) => {
  const fd = open(value, ...args);
  if (value === path && opened === undefined) {
    opened = fd;
    if (change === "replacement") { fs.renameSync(path, path + ".old"); fs.writeFileSync(path, "{}"); }
    else if (change === "growth") fs.appendFileSync(path, " ");
    else fs.truncateSync(path, 1);
  }
  return fd;
};
fs.closeSync = (fd) => { if (fd === opened) closed = true; return close(fd); };
fs.readSync = (...args) => { reads++; return read(...args); };
syncBuiltinESMExports();
try { retireDependencyCache(path, "0".repeat(64), 1000); throw new Error("accepted changed plan"); }
catch (error) { if (error.retirement?.reason !== "preimage-changed") throw error; }
if (reads !== 0 || !closed) throw new Error("changed plan was read or descriptor leaked");
`,
      ]);
      succeeded(result, change);
      assert.equal(existsSync(join(f.root, ".cache")), false);
    }
  },
);

test(
  "retained frozen reader receives an atomic current-owner hold before projection",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const older = join(f.root, "frozen/scripts/pr-lib");
    mkdirSync(older, { recursive: true });
    for (const name of [
      "cache-lifetime-process.py",
      "git-invocation.mjs",
      "materialize-dependencies.mjs",
    ]) {
      symlinkSync(resolve("scripts/pr-lib", name), join(older, name));
    }
    const frozen = join(older, "cache-lifetime.mjs");
    const current = readFileSync(lifetime, "utf8");
    const start = current.indexOf("export function holdDependencyCache(lock, entry, anchor) {");
    const end = current.indexOf("\nexport function stageDependencyCache", start);
    assert.ok(start > 0 && end > start);
    // This is the shipped f21b3e01 hold boundary: it cannot reconcile a detached
    // precommit directory. The parent must hold it before this reader runs.
    const historicalHold = `export function holdDependencyCache(lock, entry, anchor) {
  const context = ledger(lock);
  if (dirname(entry) !== context.cache || !/^[a-f0-9]{64}$/.test(basename(entry))) {
    throw new Error("PR dependency installation is outside the lifetime namespace");
  }
  const present = lstatSync(entry, { throwIfNoEntry: false });
  const row = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(basename(entry));
  if (!present && !row) {
    return false;
  }
  if (!present || !row) {
    throw new Error("PR dependency installation ledger differs; retain installation");
  }
  acquire(context, entry, anchor);
  return true;
}
`;
    writeFileSync(
      frozen,
      (current.slice(0, start) + historicalHold + current.slice(end)).replace(
        "export function holdDependencyCacheForHandoff(",
        "function holdDependencyCacheForHandoff(",
      ),
    );
    const frozenBytes = readFileSync(frozen);
    const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
    const run = (name, body, source = lifetime) => {
      const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.${name}`);
      mkdirSync(anchor, { mode: 0o700 });
      writeFileSync(join(anchor, "package.json"), readFileSync(join(f.repo, "package.json")));
      const fd = openSync(anchor, "r");
      try {
        return body(anchor, fd, (code) =>
          f.run(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
import fs from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as api from ${JSON.stringify(pathToFileURL(source).href)};
const cache = ${JSON.stringify(cache)};
const anchor = api.claimCreatedAnchor(${JSON.stringify(anchor)}, ${process.pid});
${code}`,
            ],
            { stdio: ["ignore", "pipe", "pipe", ...Array(6).fill("ignore"), fd] },
          ),
        );
      } finally {
        closeSync(fd);
      }
    };
    run("seed", (anchor, fd, child) => {
      succeeded(f.runFrozen(anchor, fd, [floor, floor], frozen));
      succeeded(
        child(
          "api.retireAnchorDependencies(anchor, () => fs.rmSync(anchor.path, {recursive:true}));",
        ),
      );
    });
    const keys = readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
    assert.equal(keys.length, 1);
    const entry = join(cache, keys[0]);
    const before = identity(entry);
    const planResult = f.run(process.execPath, [
      "--input-type=module",
      "-e",
      `
import {planDependencyCacheRetirement} from ${JSON.stringify(pathToFileURL(lifetime).href)};
console.log(JSON.stringify(planDependencyCacheRetirement(${JSON.stringify(keys[0])}, 55000)));`,
    ]);
    succeeded(planResult);
    const plan = JSON.parse(planResult.stdout);
    const planPath = join(f.root, "plan.json");
    writeFileSync(planPath, planResult.stdout);
    const digest = createHash("sha256").update(planResult.stdout).digest("hex");
    const ledgerBeforeExpiry = readFileSync(join(cache, "lifetime.sqlite"));
    run("detach-deadline", (_anchor, _fd, child) =>
      succeeded(
        child(`
const { performance } = await import("node:perf_hooks");
let clock = 0, inspected = false, finalReads = 0, renames = 0;
Object.defineProperty(performance, "now", { value: () => clock });
const spawn = cp.spawnSync, list = fs.readdirSync, rename = fs.renameSync;
cp.spawnSync = (command, args, options) => {
  const candidate = options?.input && JSON.parse(options.input).candidates?.[0];
  if (!candidate?.settledInstallation) return spawn(command, args, options);
  if (!candidate.checkOnly || inspected) throw new Error("started another worker");
  inspected = true;
  return {status:0, stdout:JSON.stringify({results:[{id:candidate.id, state:"verified"}]}), stderr:""};
};
fs.readdirSync = (path, ...args) => {
  const result = list(path, ...args);
  if (inspected && path === cache && ++finalReads === 2) clock = 55_001;
  return result;
};
fs.renameSync = (...args) => { renames++; return rename(...args); };
syncBuiltinESMExports();
try { api.retireDependencyCache(${JSON.stringify(planPath)}, ${JSON.stringify(digest)}, 55000); throw new Error("accepted expired detach"); }
catch (error) { if (error.retirement?.reason !== "operation-timeout" || error.retirement.committed !== false) throw error; }
if (finalReads < 2 || renames !== 0) throw new Error("detached after final checks exhausted budget");
`),
      ),
    );
    assert.deepEqual(identity(entry), before);
    assert.deepEqual(readFileSync(join(cache, "lifetime.sqlite")), ledgerBeforeExpiry);
    run("interrupt", (_anchor, _fd, child) =>
      succeeded(
        child(`
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (options?.input && JSON.parse(options.input).candidates?.[0]?.settledInstallation) {
    return {status:0, stdout:JSON.stringify({results:[{id:${JSON.stringify(keys[0])}, state:"verified"}]}), stderr:""};
  }
  return spawn(command, args, options);
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => { rename(from, to); if (from === ${JSON.stringify(entry)}) throw new Error("fixture interruption"); };
syncBuiltinESMExports();
try { api.retireDependencyCache(${JSON.stringify(planPath)}, ${JSON.stringify(digest)}, 55000); throw new Error("not interrupted"); }
catch (error) { if (error.message !== "fixture interruption") throw error; }
`),
      ),
    );
    assert.equal(existsSync(entry), false);
    run(
      "old-reader",
      (_anchor, _fd, child) => {
        const red = child(
          `api.withDependencyCacheLock(cache, lock => api.holdDependencyCache(lock, ${JSON.stringify(entry)}, anchor));`,
        );
        assert.equal(red.status, 1);
        assert.match(red.stderr, /installation ledger differs; retain installation/);
      },
      frozen,
    );
    const beforeRefusal = readdirSync(cache).sort();
    run("incapable", (anchor, fd) => {
      const refused = f.runFrozen(anchor, fd, [], frozen, undefined, frozen);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /cache owner cannot restore and hold/);
    });
    assert.deepEqual(readdirSync(cache).sort(), beforeRefusal);
    for (const name of ["restored", "healthy"]) {
      run(
        name,
        (anchor, fd, child) => {
          const projected = f.runFrozen(anchor, fd, [], frozen);
          succeeded(projected, name);
          assert.match(projected.stderr, /Using frozen scripts\/pr dependency installation/);
          assert.deepEqual(identity(entry), before);
          // Execute the frozen hold itself after handoff, not just a current-reader assertion.
          succeeded(
            child(`
if (!api.withDependencyCacheLock(cache, lock => api.holdDependencyCache(lock, ${JSON.stringify(entry)}, anchor))) throw new Error("missing hold");
api.retireAnchorDependencies(anchor, () => fs.rmSync(anchor.path, {recursive:true}));
`),
          );
        },
        frozen,
      );
    }
    assert.deepEqual(readFileSync(frozen), frozenBytes);
    assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
    try {
      assert.ok(
        db.prepare("SELECT last_used FROM installations WHERE key = ?").get(keys[0]).last_used >
          plan.lastUsed,
      );
    } finally {
      db.close();
    }
    const stale = f.run(process.execPath, [
      "--input-type=module",
      "-e",
      `
import {retireDependencyCache} from ${JSON.stringify(pathToFileURL(lifetime).href)};
retireDependencyCache(${JSON.stringify(planPath)}, ${JSON.stringify(digest)}, 55000);`,
    ]);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /retirement preimage changed/);
    assert.deepEqual(identity(entry), before);
  },
);

test(
  "retained handoff replays a settled publication before deferring child collection",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const entry = createHash("sha256")
      .update(
        JSON.stringify([f.revision, process.platform, process.arch, process.versions.modules]),
      )
      .digest("hex");
    const { api, cache, db, requested, kinds, stage } = await replayFixture(t, f, entry);
    const publisher = stage("a");
    const marker = join(requested, "interrupted");
    writeFileSync(join(publisher.path, "interrupted"), "old");
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    const launch = (defer) =>
      f.run(
        "/bin/bash",
        [
          "-euc",
          `
${functions}
requested_subcommand=merge-run
canonical_repo_root="$1"
pr_bootstrap_root="$2"
pr_exporter_command=(bash -p)
pr_exporter_path=scripts/pr-lib/export-tree.sh
pr_bootstrap_revision="${bootstrapRevision}"
bootstrap_helper="$5"
pr_verify_bootstrap() { test "$pr_bootstrap_root/scripts/pr-lib/cache-lifetime.mjs" = "$bootstrap_helper"; }
pr_prepare_cache_owner() { pr_cache_owner_root="$pr_bootstrap_root"; }
anchor="$HOME/openclaw-pr-anchor-v3.$$.wrapper"
mkdir -m 700 "$anchor"
cp "$1/package.json" "$anchor/package.json"
exec 9< "$anchor"
pr_prepare_dependency_handoff "$5" "$4" bootstrap "$3" "$anchor/node_modules"
test "$OPENCLAW_PR_CACHE_COLLECTION_PID" = "$$"
test "$OPENCLAW_PR_DEFER_CACHE_COLLECTION" = 1
/bin/bash -euc 'test "$OPENCLAW_PR_DEFER_CACHE_COLLECTION" = 1; node "$1" collect' child "$5"
`,
          "fixture",
          f.repo,
          resolve("."),
          owner,
          f.revision,
          lifetime,
        ],
        {
          env: {
            ...f.env,
            OPENCLAW_PR_GIT: "/usr/bin/git",
            NODE_OPTIONS: "--import=" + f.preload([floor, floor]),
            ...(defer ? { OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" } : {}),
          },
        },
      );
    for (const defer of [false, true]) {
      if (defer) {
        publisher.release();
      }
      const skipped = launch(defer);
      assert.equal(skipped.status, 1, skipped.stderr);
      assert.match(skipped.stderr, /installation ledger differs; retain installation/);
      assert.doesNotMatch(skipped.stderr, /capacity-probes=[1-9]|Skipping PR dependency cache/);
      assert.equal(readFileSync(marker, "utf8"), "old");
      assert.deepEqual(kinds(), ["install"]);
    }
    const result = launch(false);
    succeeded(result);
    assert.match(
      result.stderr,
      /Using frozen scripts\/pr[\s\S]*retained workflow .* deferral in the child/,
    );
    assert.match(result.stderr, /capacity-probes=2/);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(kinds(), []);
    assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\n");
    const row = db.prepare("SELECT anchor_path FROM holds WHERE entry_key = ?").get(entry);
    assert.equal(
      realpathSync(join(row.anchor_path, "node_modules/tsx")),
      join(requested, "node_modules/tsx"),
    );
  },
);

for (const route of ["standalone", "related", "unrelated"]) {
  test(
    `interrupted replay recovers a publication in either filename order on ${route}`,
    { skip: process.platform === "win32" },
    async (t) => {
      for (const first of [true, false]) {
        const { api, cache, db, requested, kinds, stage, miss, collect } = await replayFixture(t);
        seedInstallations(cache, db, 1, 6);
        const [retired] = api.withDependencyCacheLock(cache, (cacheLock) =>
          api.collectUnusedDependencyCaches(cacheLock),
        );
        const detached = identity(retired);
        const stages = [stage("a"), stage("b")].toSorted((a, b) => a.path.localeCompare(b.path));
        const [publisher, competitor] = first ? stages : stages.toReversed();
        api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
        publisher.release();
        competitor.release();
        if (route === "standalone") {
          collect();
        } else {
          miss("caller", ["retire"], route === "related" ? requested : join(cache, key(6)));
        }
        assert.equal(existsSync(competitor.path), false);
        assert.equal(existsSync(requested), false);
        assert.deepEqual(kinds(), ["retire"]);
        assert.deepEqual(identity(retired), detached);
        assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
        collect();
        assert.equal(existsSync(retired), false);
        assert.deepEqual(kinds(), ["retire"]);
      }
    },
  );
}

test(
  "interrupted publication protects distinct nested anchors sharing one operation lease",
  { skip: process.platform === "win32" },
  async (t) => {
    const { api, cache, db, requested, kinds, stage, collect, miss } = await replayFixture(t);
    const publisher = stage("a");
    const nested = publisher.nestedStage();
    assert.notEqual(identity(nested)[1], identity(publisher.path)[1]);
    const leases = db.prepare("SELECT anchor_path, lease_path, retired FROM operation_lifetimes");
    const owners = leases.all();
    assert.equal(owners.length, 2);
    assert.notEqual(owners[0].anchor_path, owners[1].anchor_path);
    assert.equal(owners[0].lease_path, owners[1].lease_path);
    rmSync(nested, { recursive: true });
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    const before = identity(requested);
    collect();
    assert.deepEqual(identity(requested), before);
    assert.deepEqual(leases.all(), owners);
    assert.deepEqual(kinds(), ["install", "install"]);
    publisher.release();
    miss("caller");
    assert.deepEqual(leases.all(), []);
    assert.equal(existsSync(owners[0].lease_path), false);
  },
);

test(
  "interrupted replay protects live competitors and defers recovery beyond the four-slot limit",
  { skip: process.platform === "win32" },
  async (t) => {
    const { api, cache, requested, kinds, stage, collect } = await replayFixture(t);
    const [publisher, ...competitors] = ["a", "b", "c", "d"]
      .map((suffix) => stage(suffix))
      .toSorted((a, b) => a.path.localeCompare(b.path));
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    const before = identity(requested);
    publisher.release();
    collect();
    assert.deepEqual(identity(requested), before);
    assert.ok(competitors.every((item) => existsSync(item.path)));
    for (const competitor of competitors) {
      competitor.release();
    }
    collect();
    assert.deepEqual(identity(requested), before);
    assert.equal(competitors.filter((item) => existsSync(item.path)).length, 2);
    assert.deepEqual(kinds(), ["install", "install", "install"]);
    collect();
    assert.equal(existsSync(requested), false);
    assert.deepEqual(kinds(), []);
  },
);

test(
  "interrupted publication after a completed eviction replays before the stale retirement",
  { skip: process.platform === "win32" },
  async (t) => {
    const { api, cache, db, requested, kinds, stage, miss, collect } = await replayFixture(t);
    seedInstallations(cache, db);
    const prior = identity(requested);
    collect();
    assert.equal(existsSync(requested), false);
    assert.deepEqual(kinds(), ["retire"]);
    const publisher = stage("a");
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    assert.deepEqual(kinds(), ["install", "retire"]);
    const publication = identity(requested);
    const update = db.prepare("UPDATE dependency_transitions SET ino = ? WHERE kind = 'retire'");
    update.run(publication[1]);
    for (const current of ["", join(cache, key(1)), requested]) {
      const detached = api.withDependencyCacheLock(cache, (cacheLock) =>
        api.collectUnusedDependencyCaches(cacheLock, current),
      );
      assert.deepEqual(detached, []);
      assert.deepEqual(identity(requested), publication);
      assert.deepEqual(kinds(), ["install", "retire"]);
    }
    update.run(prior[1]);
    publisher.release();
    for (const role of ["caller", "again"]) {
      miss(role);
      assert.equal(db.prepare("SELECT count(*) AS n FROM installations").get().n, 4);
    }
  },
);

for (const first of ["lookup", "standalone"]) {
  test(
    `interrupted intent before mkdir allows a verified publication to recover on ${first}`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { api, cache, db, requested, kinds, stage, miss, collect } = await replayFixture(t);
      const publisher = stage("a");
      const pending = stage("b", true);
      api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
      publisher.release();
      if (first === "standalone") {
        pending.release();
        collect();
        assert.equal(existsSync(requested), false);
        assert.deepEqual(kinds(), []);
      } else {
        miss("caller", ["install"]);
        const retained = db.prepare("SELECT path FROM dependency_transitions").get();
        assert.equal(retained.path, pending.path);
        pending.release();
      }
      miss("again");
      assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
    },
  );

  test(
    `interrupted intent before mkdir allows a verified eviction to recover on ${first}`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { db, requested, kinds, stage, miss, collect, interruptDetach } =
        await replayFixture(t);
      const original = stage("a");
      const pending = stage("b", true);
      interruptDetach(original);
      assert.deepEqual(kinds(), ["install", "retire"]);
      if (first === "standalone") {
        collect();
        assert.equal(existsSync(requested), false);
        assert.deepEqual(kinds(), ["install", "retire"]);
      } else {
        miss("caller", ["install", "retire"]);
      }
      pending.release();
      miss("again");
      assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
    },
  );

  test(
    `interrupted staging settles a private empty directory left after mkdir on ${first}`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { api, cache, db, requested, kinds, stage, miss, collect } = await replayFixture(t);
      const [publisher, pending] = [stage("a"), stage("b")].toSorted((a, b) =>
        a.path.localeCompare(b.path),
      );
      db.prepare(
        "UPDATE dependency_transitions SET dev = NULL, ino = NULL, uid = NULL, mode = NULL WHERE path = ?",
      ).run(pending.path);
      api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
      publisher.release();
      const before = [pending.path, requested].map(identity);
      collect();
      assert.deepEqual([pending.path, requested].map(identity), before);
      pending.release();
      if (first === "standalone") {
        collect();
      } else {
        miss("caller");
      }
      assert.equal(existsSync(pending.path), false);
      assert.equal(existsSync(requested), false);
      assert.deepEqual(kinds(), []);
      miss("again");
    },
  );

  test(
    `interrupted staging with a distinct failed install preserves detach ownership on ${first}`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { api, cache, db, requested, kinds, stage, miss, collect, interruptDetach } =
        await replayFixture(t);
      const original = stage("a");
      const failed = stage("b");
      interruptDetach(original);
      rmSync(failed.path, { recursive: true });
      assert.deepEqual(kinds(), ["install", "retire"]);
      if (first === "standalone") {
        failed.release();
        const duplicate = join(cache, "retired-b");
        const before = identity(requested);
        db.prepare(
          "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
        ).run(duplicate, key(0), ...before);
        assert.throws(
          () =>
            api.withDependencyCacheLock(cache, (cacheLock) =>
              api.collectUnusedDependencyCaches(cacheLock),
            ),
          /retirement identity is ambiguous/,
        );
        assert.deepEqual(identity(requested), before);
        db.prepare("DELETE FROM dependency_transitions WHERE path = ?").run(duplicate);
        collect();
      } else {
        miss("caller", ["install", "retire"]);
        failed.release();
      }
      assert.equal(existsSync(requested), false);
      assert.equal(existsSync(join(cache, "retired-a")), false);
      assert.equal(db.prepare("SELECT count(*) AS n FROM installations").get().n, 4);
      miss("again");
      assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
    },
  );

  test(
    `interrupted publication with a failed competing installer recovers on ${first}`,
    { skip: process.platform === "win32" },
    async (t) => {
      const { api, cache, db, requested, kinds, stage, miss, collect } = await replayFixture(t);
      const publisher = stage("a");
      const failed = stage("b");
      assert.notEqual(identity(publisher.path)[1], identity(failed.path)[1]);
      rmSync(failed.path, { recursive: true });
      api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
      const before = identity(requested);
      publisher.release();
      if (first === "standalone") {
        collect();
        assert.deepEqual(identity(requested), before);
        assert.deepEqual(kinds(), ["install", "install"]);
      }
      failed.release();
      if (first === "standalone") {
        collect();
        assert.equal(existsSync(requested), false);
        assert.deepEqual(kinds(), []);
      } else {
        miss("caller");
      }
      miss("again");
      assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
    },
  );
}

test(
  "interrupted intent before mkdir can settle only its own record beside an unrelated entry",
  { skip: process.platform === "win32" },
  async (t) => {
    const { db, requested, kinds, stage, collect } = await replayFixture(t);
    const pending = stage("a", true);
    mkdirSync(requested, { mode: 0o700 });
    const before = identity(requested);
    pending.release();
    collect();
    assert.deepEqual(identity(requested), before);
    assert.deepEqual(kinds(), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 0);
  },
);

test(
  "interrupted staging retains nonempty stages without blocking independent eviction",
  { skip: process.platform === "win32" },
  async (t) => {
    const { api, cache, db, requested, kinds, stage, run } = await replayFixture(t);
    const pending = stage("a");
    pending.release();
    const collect = () =>
      api.withDependencyCacheLock(cache, (cacheLock) =>
        api.collectUnusedDependencyCaches(cacheLock),
      );
    db.exec("UPDATE dependency_transitions SET dev = NULL");
    assert.throws(collect, /transition identity changed/);
    db.exec("UPDATE dependency_transitions SET ino = NULL, uid = NULL, mode = NULL");
    const marker = join(pending.path, "replacement");
    writeFileSync(marker, "retain");
    const publisher = stage("b");
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    publisher.release();
    const leases = db.prepare("SELECT lease_path FROM operation_lifetimes ORDER BY lease_path");
    const protectedPaths = () => [
      pending.path,
      requested,
      ...leases.all().map((row) => row.lease_path),
    ];
    const before = protectedPaths().map(identity);
    assert.equal(before.length, 4);
    seedInstallations(cache, db, 1);
    const commands = {
      lookup: "api.collectAndHoldDependencyCache(cache, entry, anchor);",
      sweep: "api.sweepDependencyCaches();",
      direct:
        "process.stdout.write(JSON.stringify(api.withDependencyCacheLock(cache, lock => api.collectUnusedDependencyCaches(lock))));",
    };
    for (const [index, [role, body]] of Object.entries(commands).entries()) {
      seedInstallations(cache, db, index + 5, index + 6);
      const oldest = join(cache, key(index + 1));
      const previous = identity(oldest);
      const result = run(role, body);
      if (role === "lookup") {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /installation ledger differs/);
      } else {
        succeeded(result);
      }
      assert.match(
        result.stderr,
        /Warning: retaining PR dependency cache entries: (?:ENOTEMPTY|EEXIST)/,
      );
      assert.deepEqual(protectedPaths().map(identity), before);
      assert.equal(readFileSync(marker, "utf8"), "retain");
      assert.deepEqual(kinds(), ["install", "install", "retire"]);
      assert.equal(existsSync(oldest), false);
      assert.equal(db.prepare("SELECT count(*) AS n FROM installations").get().n, 4);
      const detached = db
        .prepare("SELECT path FROM dependency_transitions WHERE kind = 'retire'")
        .get();
      if (role === "direct") {
        assert.deepEqual(JSON.parse(result.stdout), [detached.path]);
        assert.deepEqual(identity(detached.path), previous);
      } else {
        assert.equal(existsSync(detached.path), false);
      }
    }
  },
);

test(
  "interrupted publication retains ambiguous or unverified competing records",
  { skip: process.platform === "win32" },
  async (t) => {
    const { api, cache, db, requested, kinds, stage } = await replayFixture(t);
    const publisher = stage("a");
    const failed = stage("b");
    const record = db
      .prepare("SELECT rowid, * FROM dependency_transitions WHERE path = ?")
      .get(failed.path);
    const replacementPath = join(cache, "replacement");
    mkdirSync(replacementPath, { mode: 0o700 });
    rmSync(failed.path, { recursive: true });
    api.withDependencyCacheLock(cache, () => renameSync(publisher.path, requested));
    publisher.release();
    failed.release();
    const before = identity(requested);
    const refusal = (error) => {
      for (const current of [requested, ""]) {
        assert.throws(
          () =>
            api.withDependencyCacheLock(cache, (cacheLock) =>
              api.collectUnusedDependencyCaches(cacheLock, current),
            ),
          error,
        );
        assert.deepEqual(identity(requested), before);
        assert.deepEqual(kinds(), ["install", "install"]);
      }
    };
    for (const [field, value, error] of [
      ["ino", before[1], /ambiguous/],
      ["ino", null, /ambiguous/],
      ["ino", "invalid", /ambiguous/],
      ["ino", "18446744073709551616", /ambiguous/],
      ["anchor_ino", "0", /ambiguous/],
      ["path", join(cache, "retired-a"), /outside the lifetime namespace/],
    ]) {
      const update = db.prepare(`UPDATE dependency_transitions SET ${field} = ? WHERE rowid = ?`);
      update.run(value, record.rowid);
      refusal(error);
      update.run(record[field], record.rowid);
    }
    db.prepare(
      "UPDATE dependency_transitions SET dev = NULL, ino = NULL, uid = NULL, mode = NULL, anchor_ino = '0' WHERE rowid = ?",
    ).run(record.rowid);
    refusal(/ambiguous/);
    db.prepare(
      "UPDATE dependency_transitions SET dev = ?, ino = ?, uid = ?, mode = ?, anchor_ino = ? WHERE rowid = ?",
    ).run(record.dev, record.ino, record.uid, record.mode, record.anchor_ino, record.rowid);
    const replacement = identity(replacementPath);
    renameSync(replacementPath, failed.path);
    refusal(/stage identity changed|transition identity changed/);
    assert.deepEqual(identity(failed.path), replacement);
  },
);

test(
  "interrupted publication settles its owner before unrelated pending lifetimes consume the sweep",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const api = await import(pathToFileURL(lifetime));
    const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
    api.withDependencyCacheLock(cache, () => {});
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
    try {
      seedInstallations(cache, db);
      const anchors = [];
      for (let index = 0; index < 2; index++) {
        const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.${index}`);
        mkdirSync(anchor, { mode: 0o700 });
        anchors.push(anchor);
        const lease = join(cache, `lifetime-${process.pid}-a${index}`);
        closeSync(openSync(lease, "wx", 0o600));
        db.prepare("INSERT INTO operation_lifetimes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)").run(
          anchor,
          ...identity(anchor),
          lease,
          ...identity(lease),
        );
        db.prepare("INSERT INTO pending_lifetimes VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          join(f.root, `pending-${index}`),
          ...identity(anchor),
          join(cache, `lifetime-${process.pid}-b${index}`),
          1,
          0,
        );
      }
      const requested = join(cache, key(6));
      mkdirSync(requested, { mode: 0o700 });
      db.prepare(
        "INSERT INTO dependency_transitions VALUES (?, ?, 'install', ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        join(cache, `install-${process.pid}-z`),
        key(6),
        anchors[1],
        ...identity(anchors[1]).slice(0, 2),
        ...identity(requested),
      );
      const caller = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.caller`);
      mkdirSync(caller, { mode: 0o700 });
      const fd = openSync(caller, "r");
      let result;
      try {
        result = f.run(
          process.execPath,
          ["--import", f.preload([]), "--input-type=module", "-", cache, requested, caller],
          {
            input: `import { claimCreatedAnchor, collectAndHoldDependencyCache } from ${JSON.stringify(pathToFileURL(lifetime).href)};
const anchor = claimCreatedAnchor(process.argv[4], process.ppid);
if (collectAndHoldDependencyCache(process.argv[2], process.argv[3], anchor)) throw new Error("unexpected hit");`,
            stdio: ["pipe", "pipe", "pipe", ...Array(6).fill("ignore"), fd],
          },
        );
      } finally {
        closeSync(fd);
      }
      succeeded(measured(result, []));
      assert.doesNotMatch(result.stderr, /Warning:/);
      assert.equal(db.prepare("SELECT count(*) AS n FROM pending_lifetimes").get().n, 1);
      assert.deepEqual(anchors.filter(existsSync), [anchors[0]]);
      assert.equal(existsSync(requested), false);
      assert.equal(existsSync(join(cache, key(0))), false);
      assert.equal(existsSync(join(cache, key(1))), true);
    } finally {
      db.close();
    }
  },
);

test(
  "frozen installs standalone collection drains later selected paths after a refusal",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const api = await import(pathToFileURL(lifetime));
    const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
    const retired = [];
    api.withDependencyCacheLock(cache, () => {
      const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
      try {
        for (let index = 0; index < 5; index++) {
          const path = join(cache, `retired-${index}`);
          mkdirSync(path, { mode: 0o700 });
          retired.push(path);
          db.prepare(
            "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
          ).run(path, key(index), ...identity(path));
        }
      } finally {
        db.close();
      }
    });
    const result = measured(
      f.run(process.execPath, ["--import", f.preload([], false, retired[0]), lifetime, "collect"]),
      [],
    );
    succeeded(result);
    assert.match(result.stderr, /Warning:.*fixture retirement denied/);
    assert.deepEqual(
      readFileSync(join(f.root, "retire-attempts"), "utf8").trim().split("\n"),
      retired.slice(0, 4),
    );
    assert.deepEqual(retired.filter(existsSync), [retired[0], retired[4]]);
    const original = join(f.root, "original");
    const recorded = identity(retired[4]);
    renameSync(retired[4], original);
    mkdirSync(retired[4], { mode: 0o700 });
    const replacement = identity(retired[4]);
    const partial = f.run(process.execPath, ["--import", f.preload([]), lifetime, "collect"]);
    succeeded(measured(partial, []));
    assert.match(partial.stderr, /Warning:.*transition identity changed/);
    assert.deepEqual(identity(retired[4]), replacement);
    assert.equal(existsSync(retired[0]), false, "a later refusal lost an earlier retirement");
    for (const fault of [retired[4], "refuse"]) {
      renameSync(retired[4], join(f.root, fault === "refuse" ? "replacement" : "mismatch"));
      renameSync(original, retired[4]);
      const outcome = f.run(process.execPath, [
        "--import",
        f.preload([], false, "", fault),
        lifetime,
        "collect",
      ]);
      succeeded(measured(outcome, []));
      if (fault === "refuse") {
        assert.match(outcome.stderr, /Warning:.*fixture unlock refused/);
        assert.deepEqual(identity(retired[4]), recorded);
      } else {
        assert.match(outcome.stderr, /Warning:.*retirement identity changed after unlock/);
        assert.deepEqual(identity(original), recorded);
        assert.notDeepEqual(identity(retired[4]), recorded);
      }
    }
  },
);

test(
  "shared tooling reuses a collided publication before native worktree repair",
  { skip: process.platform === "win32" },
  (t) => {
    for (const layout of ["keyed", "numbered", "separate-numbered"]) {
      const numbered = layout !== "keyed";
      const f = fixture(t);
      rmSync(join(f.repo, ".git"), { recursive: true });
      const git = (...args) => f.run("git", ["--no-lazy-fetch", "-C", f.repo, ...args]);
      for (const args of [
        [
          "init",
          "-q",
          ...(layout === "separate-numbered"
            ? ["--separate-git-dir", join(f.repo, ".git-data")]
            : []),
        ],
        ["config", "user.name", "Fixture"],
        ["config", "user.email", "fixture@example.invalid"],
        ["config", "core.hooksPath", "/dev/null"],
        ["remote", "add", "origin", "https://example.invalid/project.git"],
        ["add", "package.json", "pnpm-lock.yaml"],
        ["-c", "commit.gpgSign=false", "commit", "-qm", "fixture"],
        ["update-ref", "refs/remotes/origin/main", "HEAD"],
      ]) {
        succeeded(git(...args));
      }
      const checkout = join(f.root, "consumer");
      const peer = join(f.root, "ready-peer");
      const keyed = join(
        f.root,
        "shared-pr-tooling-" +
          createHash("sha256").update(`${f.repo}\0${lock}`).digest("hex").slice(0, 16),
      );
      const target = numbered ? keyed + "-1" : keyed;
      for (const path of [checkout, peer, ...(numbered ? [keyed] : [])]) {
        succeeded(git("worktree", "add", "--detach", path, "HEAD"));
      }
      for (const path of [f.repo, peer, ...(numbered ? [keyed] : [])]) {
        mkdirSync(join(path, "node_modules/.pnpm"), { recursive: true });
        writeFileSync(
          join(path, "node_modules/.pnpm/lock.yaml"),
          path === peer ? lock : "lockfileVersion: '6.0'\n",
        );
        writeFileSync(join(path, ".openclaw-shared-tooling"), "");
      }
      const barrier =
        "data:text/javascript," +
        encodeURIComponent(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
let fired = false;
fs.renameSync = (from, to) => {
  if (!fired && from.startsWith(${JSON.stringify(join(f.root, "shared-pr-tooling-staging-"))}) && to === ${JSON.stringify(target)}) {
    fired = true;
    rename(${JSON.stringify(peer)}, to);
    const roster = spawnSync('git', ['--no-lazy-fetch', '-C', ${JSON.stringify(f.repo)}, 'worktree', 'list', '--porcelain', '-z'], {encoding:'utf8'});
    assert.equal(roster.status, 0, roster.stderr);
    assert.ok(!roster.stdout.includes('worktree ' + to + '\0'));
    fs.writeFileSync(${JSON.stringify(join(f.root, "rename-barrier"))}, 'renamed-before-repair');
  }
  return rename(from, to);
};
syncBuiltinESMExports();
`);
      const result = f.run(process.execPath, [
        "--import",
        barrier,
        "--input-type=module",
        "-e",
        `
import { toolingDependencyOptions } from ${JSON.stringify(pathToFileURL(resolve("scripts/lib/tooling-dependencies.mjs")).href)};
toolingDependencyOptions(${JSON.stringify(checkout)}, 'fixture');
`,
      ]);
      succeeded(result);
      assert.equal(readFileSync(join(f.root, "rename-barrier"), "utf8"), "renamed-before-repair");
      assert.ok(result.stderr.includes("tooling root " + target + "\n"), result.stderr);
      assert.equal(existsSync(numbered ? keyed + "-2" : keyed + "-1"), false);
      assert.ok(
        !git("worktree", "list", "--porcelain", "-z").stdout.includes("worktree " + target + "\0"),
      );
      if (layout === "separate-numbered") {
        succeeded(git("worktree", "repair", target));
        const again = f.run(process.execPath, [
          "--input-type=module",
          "-e",
          `
import { toolingDependencyOptions } from ${JSON.stringify(pathToFileURL(resolve("scripts/lib/tooling-dependencies.mjs")).href)};
toolingDependencyOptions(${JSON.stringify(checkout)}, 'fixture');
`,
        ]);
        succeeded(again);
        assert.ok(again.stderr.includes("tooling root " + target + "\n"));
        assert.equal(existsSync(keyed + "-2"), false);
      }
    }
  },
);

test(
  "shared tooling checks replacement allocation and install without blocking existing donors",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const donor = join(f.root, "donor");
    const checkout = join(f.root, "linked-checkout");
    mkdirSync(checkout);
    for (const name of ["package.json", "pnpm-lock.yaml"]) {
      writeFileSync(join(checkout, name), readFileSync(join(f.repo, name)));
    }
    for (const directory of [donor, f.repo]) {
      mkdirSync(join(directory, "node_modules/.pnpm"), { recursive: true });
      writeFileSync(join(directory, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: '6.0'\n");
    }
    const baseline = readdirSync(f.root).toSorted();
    const moduleUrl = pathToFileURL(resolve("scripts/lib/tooling-dependencies.mjs")).href;
    const run = (readings, requested = donor, refuseRemoval = false, peer = "", probe = 0) =>
      measured(
        f.run(
          process.execPath,
          [
            "--import",
            f.preload(readings, refuseRemoval),
            "--input-type=module",
            "-e",
            `import { toolingDependencyOptions } from ${JSON.stringify(moduleUrl)};
try { toolingDependencyOptions(${JSON.stringify(checkout)}, 'watch-pr-ci'); }
catch (error) { console.error(error.message); process.exitCode = 1; }`,
          ],
          {
            env: {
              ...f.env,
              OPENCLAW_PR_TOOLING_ROOT: requested,
              PR_TEST_TOOLING_PUBLICATION: peer,
              PR_TEST_PUBLICATION_PROBE: String(probe),
            },
          },
        ),
        peer && !probe ? [floor] : readings,
      );
    const publishDuringSetup = (peer, readings, probe = 0, refuseRemoval = false) => {
      const before = identity(peer);
      renameSync(peer, join(f.root, "ready-peer"));
      const result = run(readings, donor, refuseRemoval, peer, probe);
      succeeded(result, "peer published while preparing shared tooling");
      assert.ok(result.stderr.includes("tooling root " + peer + "\n"));
      assert.doesNotMatch(result.stderr, /installing matching shared tooling/);
      assert.deepEqual(identity(peer), before);
      const stages = readdirSync(f.root).filter((name) =>
        name.startsWith("shared-pr-tooling-staging-"),
      );
      assert.equal(stages.length, refuseRemoval ? 1 : 0);
      if (refuseRemoval) {
        assert.match(result.stderr, /tooling cleanup failed.*fixture removal refused/);
        assert.ok(result.stderr.includes(join(f.root, stages[0])));
        rmSync(join(f.root, stages[0]), { recursive: true });
      }
    };
    for (const requested of [donor, ""]) {
      for (const readings of [[floor - 1], ["error"]]) {
        const result = run(readings, requested);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(
          result.stderr,
          /dependency installation.*(?:space|capacity)|(?:space|capacity).*dependency installation/i,
        );
        assert.doesNotMatch(result.stderr, /Install dependencies in this checkout/);
        assert.deepEqual(readdirSync(f.root).toSorted(), baseline);
      }
    }
    const late = run([floor, floor - 1]);
    assert.equal(late.status, 1, late.stdout + late.stderr);
    assert.match(late.stderr, /Insufficient disk space/);
    assert.doesNotMatch(
      late.stderr,
      /tooling cleanup failed|Install dependencies in this checkout/,
    );
    assert.deepEqual(readdirSync(f.root).toSorted(), baseline);
    assert.equal(existsSync(join(f.root, "installed")), false);
    const refused = run([floor, floor - 1], donor, true);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /Insufficient disk space/);
    assert.match(refused.stderr, /tooling cleanup failed.*fixture removal refused/);
    assert.equal(existsSync(join(f.root, "installed")), false);
    const retained = readdirSync(f.root).filter((name) =>
      name.startsWith("shared-pr-tooling-staging-"),
    );
    assert.equal(retained.length, 1);
    assert.ok(refused.stderr.includes(join(f.root, retained[0])));
    assert.equal(existsSync(join(f.root, retained[0], "package.json")), true);
    rmSync(join(f.root, retained[0]), { recursive: true });
    succeeded(run([floor, floor]), "cold install");
    const ready = readdirSync(f.root).filter((name) =>
      /^shared-pr-tooling-[a-f0-9]{16}$/.test(name),
    );
    assert.equal(ready.length, 1);
    const published = join(f.root, ready[0]);
    assert.equal(lstatSync(join(published, ".openclaw-shared-tooling")).mode & 0o777, 0o600);
    const receipt = JSON.parse(readFileSync(join(published, ".openclaw-shared-tooling"), "utf8"));
    assert.deepEqual(receipt, {
      version: 1,
      key: ready[0],
      sourceLock: createHash("sha256").update(lock).digest("hex"),
      installedLock: createHash("sha256").update(lock).digest("hex"),
      runtime: {
        platform: process.platform,
        arch: process.arch,
        modules: process.versions.modules,
        node: process.version,
      },
    });
    publishDuringSetup(published, [floor, floor - 1]);
    publishDuringSetup(published, [floor - 1], 1);
    for (const requested of [published, donor, ""]) {
      succeeded(run([], requested), "donor or keyed cache hit");
    }
    rmSync(join(published, "node_modules/.pnpm/lock.yaml"));
    const stale = identity(published);
    succeeded(run([floor, floor], ""), "numbered replacement");
    const numbered = published + "-1";
    publishDuringSetup(numbered, [floor, floor]);
    publishDuringSetup(numbered, [floor, floor - 1], 0, true);
    publishDuringSetup(numbered, [floor, floor - 1], 2);
    publishDuringSetup(numbered, [floor, "error"], 2, true);
    assert.deepEqual(identity(published), stale);
    assert.equal(existsSync(join(numbered, "node_modules/.pnpm/lock.yaml")), true);
    assert.equal(existsSync(join(published, "node_modules")), true);
    for (const requested of [donor, ""]) {
      succeeded(run([], requested), "numbered cache hit");
    }
    assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "install\ninstall\n");
    assert.equal(
      readdirSync(f.root).some((name) => name.startsWith("shared-pr-tooling-staging-")),
      false,
    );
    for (const directory of [donor, f.repo]) {
      assert.equal(
        readFileSync(join(directory, "node_modules/.pnpm/lock.yaml"), "utf8"),
        "lockfileVersion: '6.0'\n",
      );
    }
    let previous = numbered;
    for (const [index, probe] of [
      "warning",
      "symlink",
      "wrong-output",
      "extra-output",
      "nonzero",
      "unavailable",
      "timeout",
      "shadow",
    ].entries()) {
      rmSync(join(previous, "node_modules/.pnpm/lock.yaml"));
      f.env.PR_TEST_RUNTIME_PROBE = probe;
      const result = run([floor, floor], "");
      succeeded(result, "publication with runtime probe " + probe);
      previous = published + "-" + (index + 2);
      const marker = readFileSync(join(previous, ".openclaw-shared-tooling"), "utf8");
      if (probe === "warning" || probe === "symlink") {
        if (probe === "warning") {
          assert.match(result.stderr, /fixture pnpm diagnostic/);
        }
        assert.deepEqual(JSON.parse(marker), receipt);
      } else {
        assert.equal(marker, "");
      }
      succeeded(run([], ""), "existing publication remains reusable");
      assert.equal(existsSync(join(f.root, "opaque-node-ran")), false);
    }
  },
);

test("capacity uses available blocks and rejects unknown or invalid measurements", async () => {
  const { assertDependencyInstallSpace } = await import(pathToFileURL(owner));
  const original = fs.statfsSync;
  let reading;
  fs.statfsSync = (path, options) => {
    assert.equal(path, "synthetic-installation");
    assert.deepEqual(options, { bigint: true });
    return reading;
  };
  syncBuiltinESMExports();
  try {
    for (reading of [
      { bsize: 0n, bavail: BigInt(floor) },
      { bsize: -1n, bavail: 1n },
      { bsize: 1n, bavail: -1n },
      { bsize: 1n, bavail: Number.NaN },
      { bsize: 1, bavail: Infinity },
      { bsize: 1n },
      null,
    ]) {
      assert.throws(
        () => assertDependencyInstallSpace("synthetic-installation"),
        /Cannot determine disk space/,
      );
    }
    reading = { bsize: 1n, bavail: BigInt(floor - 1), bfree: BigInt(floor * 2) };
    assert.throws(
      () => assertDependencyInstallSpace("synthetic-installation"),
      /Insufficient disk space/,
    );
    reading = { bsize: 4096n, bavail: BigInt(floor / 4096) };
    assertDependencyInstallSpace("synthetic-installation");
  } finally {
    fs.statfsSync = original;
    syncBuiltinESMExports();
  }
});
