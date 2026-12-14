import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  inspectGitObjects,
  objectBatchBytes,
  objectBatchCount,
  readGitBlobs,
} from "../../scripts/pr-lib/git-object-batch.mjs";

const helper = resolve("scripts/pr-lib/baseline-refresh.mjs");
const lifetimePreload = resolve("scripts/pr-lib/dependency-lifetime-inherit.cjs");
const oid = (bytes) =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const posix = { skip: process.platform === "win32" };

function batchFixture(t) {
  const f = fixture(t);
  const calls = [];
  const run = async (args, input, options) => {
    calls.push({ args, input, options });
    return execFileSync("git", args, { cwd: f.root, env: f.env, input, ...options });
  };
  const blob = (bytes) =>
    execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: f.root,
      env: f.env,
      input: bytes,
      encoding: "utf8",
    }).trim();
  return { ...f, calls, run, blob };
}

test("Git batches retain binary, empty, duplicate and boundary requests", posix, async (t) => {
  const f = batchFixture(t);
  const payloads = [Buffer.alloc(0), Buffer.from([0, 255, 10]), Buffer.from("tail\n")];
  const ids = payloads.map(f.blob);
  const requested = Array.from({ length: objectBatchCount }, (_, index) => ids[index % ids.length]);
  const info = await inspectGitObjects(f.run, requested);
  const actual = await readGitBlobs(
    f.run,
    requested.map((id) => info.get(id)),
  );
  assert.deepEqual(
    actual,
    requested.map((_, index) => payloads[index % payloads.length]),
  );
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].input.split("\n").length - 1, objectBatchCount);
});

test("Git batches preserve oversized inputs in separate chunks", posix, async (t) => {
  const f = batchFixture(t);
  const payloads = [
    Buffer.from("small"),
    Buffer.alloc(objectBatchBytes + 1, 0xa5),
    Buffer.from("last"),
  ];
  const ids = payloads.map(f.blob);
  const info = await inspectGitObjects(f.run, ids);
  assert.deepEqual(
    await readGitBlobs(
      f.run,
      ids.map((id) => info.get(id)),
    ),
    payloads,
  );
  assert.deepEqual(
    f.calls.slice(1).map(({ input }) => input.trim()),
    ids,
  );
});

test("Git batches leave missing and non-blob metadata to the consumer", posix, async (t) => {
  const f = batchFixture(t);
  const missing = "1".repeat(40);
  const commit = f.git(["rev-parse", "HEAD"]);
  const info = await inspectGitObjects(f.run, [missing, commit]);
  assert.equal(info.get(missing), null);
  assert.equal(info.get(commit).type, "commit");
});

test("Git batches retain replacement bodies and reject changed sizes", posix, async (t) => {
  const f = batchFixture(t);
  const original = f.blob(Buffer.from("original"));
  const first = f.blob(Buffer.from("replaced"));
  const sameSize = f.blob(Buffer.from("changed!"));
  const longer = f.blob(Buffer.from("different size"));
  f.git(["replace", original, first]);
  const info = await inspectGitObjects(f.run, [original]);
  assert.deepEqual(await readGitBlobs(f.run, [info.get(original)]), [Buffer.from("replaced")]);
  f.git(["replace", "-f", original, sameSize]);
  assert.deepEqual(await readGitBlobs(f.run, [info.get(original)]), [Buffer.from("changed!")]);
  f.git(["replace", "-f", original, longer]);
  await assert.rejects(readGitBlobs(f.run, [info.get(original)]), /metadata changed/);
});

test("Git blob reads retain annotated replacement-tag coercion", posix, async (t) => {
  const f = batchFixture(t);
  const original = f.blob(Buffer.from("original"));
  const replacement = f.blob(Buffer.from("replacement body"));
  f.git(["tag", "-a", "replacement", replacement, "-m", "replacement fixture"]);
  f.git(["replace", "-f", original, f.git(["rev-parse", "replacement"])]);
  const info = await inspectGitObjects(f.run, [original]);
  assert.equal(info.get(original).type, "tag");
  assert.deepEqual(await readGitBlobs(f.run, [info.get(original)]), [
    Buffer.from("replacement body"),
  ]);
});

test(
  "Git batches reject malformed metadata and content after successful child exit",
  posix,
  async (t) => {
    const f = batchFixture(t);
    const id = f.blob(Buffer.from("abc"));
    const info = await inspectGitObjects(f.run, [id]);
    const valid = await f.run(["cat-file", "--batch"], `${id}\n`, {});
    const badContents = [
      valid.subarray(0, 20),
      Buffer.from(valid.toString().replace(id, "2".repeat(40))),
      Buffer.from(valid.toString().replace("blob 3", "tree 3")),
      Buffer.from(valid.toString().replace("blob 3", "blob 2")),
      valid.subarray(0, valid.length - 1),
      Buffer.concat([valid, Buffer.from("extra")]),
      Buffer.from(`${id} missing\n`),
    ];
    for (const bytes of badContents) {
      await assert.rejects(readGitBlobs(async () => bytes, [info.get(id)]));
    }
    for (const header of [
      `${id} blob -1\n`,
      `${id} blob 9007199254740992\n`,
      `${id} blob 3\nextra`,
      `${"2".repeat(40)} blob 3\n`,
      `${id} blob 3`,
    ]) {
      await assert.rejects(inspectGitObjects(async () => Buffer.from(header), [id]));
    }
    await assert.rejects(
      readGitBlobs(async () => {
        throw new Error("child failed");
      }, [info.get(id)]),
      /child failed/,
    );
  },
);

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-captured-input-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, ".local", "tmp");
  mkdirSync(scratch, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    TMPDIR: scratch,
  };
  delete env.NODE_OPTIONS;
  delete env.OPENCLAW_PR_LIFETIME_FILE;
  delete env.OPENCLAW_PR_LIFETIME_ANCESTORS;
  const git = (args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", "/dev/null"]);
  writeFileSync(join(root, ".gitignore"), ".local/\n");
  git(["add", ".gitignore"]);
  git(["commit", "-qm", "fixture"]);
  const head = git(["rev-parse", "HEAD"]);
  const realGit = execFileSync("which", ["git"], { env, encoding: "utf8" }).trim();
  const proxy = join(root, ".local", "git-proxy");
  const marker = join(root, ".local", "drained");
  writeFileSync(
    proxy,
    `#!/usr/bin/env python3
import fcntl,os,signal,subprocess,sys,time
args=sys.argv[1:]
if args and args[0]=='show' and os.environ.get('INPUT_REMOVE_PROXY'):
 result=subprocess.run([${JSON.stringify(realGit)},*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 os.unlink(__file__)
 sys.stdout.buffer.write(result.stdout);sys.stderr.buffer.write(result.stderr);sys.exit(result.returncode)
if args and args[0]=='hash-object':
 if os.environ.get('INPUT_NOTIFY'):
  deadline=time.monotonic()+3
  while not os.path.exists(os.environ['INPUT_NOTIFY']) and time.monotonic()<deadline: time.sleep(0.01)
  if not os.path.exists(os.environ['INPUT_NOTIFY']):
   sys.stderr.write('owner notification could not progress during Git input\\n');sys.exit(95)
 if os.environ.get('INPUT_LIFETIME'):
  probe=os.open(os.environ['OPENCLAW_PR_LIFETIME_FILE'],os.O_RDWR)
  try:
   try: fcntl.flock(probe,fcntl.LOCK_EX|fcntl.LOCK_NB)
   except BlockingIOError: pass
   else: sys.stderr.write('dependency lifetime was not retained\\n');sys.exit(94)
  finally: os.close(probe)
 if os.environ.get('INPUT_EARLY_CLOSE'):
  os.close(0)
  sys.stdout.write(os.environ['INPUT_EXPECTED_OID']+'\\n');sys.stdout.flush()
  if os.environ['INPUT_EARLY_CLOSE']=='hold': signal.pause()
  sys.exit(0)
 payload=sys.stdin.buffer.read()
 if os.environ.get('INPUT_MUTATE'):
  open('.local/correction-review.json','wb').write(b'changed after capture')
 if os.environ.get('INPUT_GIT_FAILURE'):
  sys.stdout.buffer.write(bytes([0,255,10]));sys.stdout.flush()
  sys.stderr.write('fixture Git hash failure\\n');sys.exit(37)
 result=subprocess.run([${JSON.stringify(realGit)},*args],input=payload,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 sys.stdout.buffer.write(result.stdout);sys.stdout.flush()
 sys.stderr.buffer.write(result.stderr);sys.stderr.flush()
 if os.environ.get('INPUT_WARNING'):
  sys.stderr.write('fixture Git hash warning\\n');sys.stderr.flush()
 if os.environ.get('INPUT_DRAIN'):
  if os.fork()==0:
   os.close(0);os.close(1);time.sleep(0.05)
   open(${JSON.stringify(marker)},'w').write('drained')
   os._exit(0)
 sys.exit(result.returncode)
if args and args[0]=='diff' and os.environ.get('INPUT_DRAIN') and not os.path.exists(${JSON.stringify(marker)}):
 sys.stderr.write('advanced before child stdio drained\\n');sys.exit(93)
os.execv(${JSON.stringify(realGit)},[${JSON.stringify(realGit)},*args])
`,
  );
  chmodSync(proxy, 0o700);
  const run = (bytes, overrides = {}, limited = false, lifetime = false) => {
    const path = ".local/correction-review.json";
    writeFileSync(join(root, path), bytes);
    const args = [helper, "check-source", "42", head, root, root, "invalid-lock", head];
    let executable = process.execPath;
    let childArgs = args;
    const options = {
      ...env,
      OPENCLAW_PR_GIT: proxy,
      INPUT_EXPECTED_OID: oid(bytes),
      ...overrides,
    };
    if (limited || lifetime) {
      executable = "python3";
      const setup = [];
      if (limited) {
        setup.push(
          "import resource",
          "signal.signal(signal.SIGXFSZ,signal.SIG_IGN)",
          "resource.setrlimit(resource.RLIMIT_FSIZE,(1024,1024))",
        );
      }
      if (lifetime) {
        const file = join(root, ".local", "lifetime");
        writeFileSync(file, "", { mode: 0o600 });
        options.OPENCLAW_PR_LIFETIME_FILE = file;
        options.NODE_OPTIONS = `--require=${lifetimePreload}`;
        options.INPUT_LIFETIME = "1";
        setup.push(
          "fd=os.open(os.environ['OPENCLAW_PR_LIFETIME_FILE'],os.O_RDWR)",
          "fcntl.flock(fd,fcntl.LOCK_SH)",
          "os.dup2(fd,7)",
          "os.set_inheritable(7,True)",
        );
      }
      childArgs = [
        "-c",
        ["import fcntl,os,signal,sys", ...setup, "os.execv(sys.argv[1],sys.argv[1:])"].join(";"),
        process.execPath,
        ...args,
      ];
    }
    const result = spawnSync(executable, childArgs, {
      cwd: root,
      env: options,
      input: `${path} ${oid(bytes)}\n`,
      encoding: "utf8",
      detached: true,
      timeout: 10000,
    });
    if (result.error?.code === "ETIMEDOUT") {
      try {
        process.kill(-result.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") {
          throw error;
        }
      }
    }
    assert.equal(result.error, undefined, result.stderr);
    assert.deepEqual(readdirSync(scratch), []);
    return result;
  };
  return { root, proxy, marker, run, git, env };
}

test("captured input keeps exact binary bytes and never spools", posix, (t) => {
  const f = fixture(t);
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from([0, 255, 254, 10]),
    Buffer.from("x\r\n\n"),
    Buffer.alloc(32 * 1024 * 1024, 0xa5),
  ]) {
    const result = f.run(bytes, {}, true);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing baseline transition operation owner\./);
  }
});

test("captured input does not reopen a mutated authority path", posix, (t) => {
  const f = fixture(t);
  const result = f.run(Buffer.from("original\n"), { INPUT_MUTATE: "1" });
  assert.match(result.stderr, /Missing baseline transition operation owner\./);
  assert.equal(
    readFileSync(join(f.root, ".local/correction-review.json"), "utf8"),
    "changed after capture",
  );
});

test("captured input retains the native inherited dependency lifetime", posix, (t) => {
  const f = fixture(t);
  const result = f.run(Buffer.alloc(256 * 1024, 0xa5), {}, false, true);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing baseline transition operation owner\./);
});

test("owner notifications progress while Git consumes captured input", posix, (t) => {
  const f = fixture(t);
  const notice = join(f.root, ".local", "notice");
  const preload = join(f.root, ".local", "notify.mjs");
  writeFileSync(
    preload,
    `
import cp from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['execFile','execFileSync']) {
 const original=cp[name];
 cp[name]=function(file,args,...rest) {
  if(args?.[0]==='hash-object') setTimeout(()=>writeFileSync(process.env.INPUT_NOTIFY,'ready'),0);
  return original.call(this,file,args,...rest);
 };
}
syncBuiltinESMExports();
`,
  );
  const result = f.run(Buffer.alloc(256 * 1024, 0xa5), {
    INPUT_NOTIFY: notice,
    NODE_OPTIONS: `--import=${preload}`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing baseline transition operation owner\./);
  assert.equal(readFileSync(notice, "utf8"), "ready");
});

test("captured input waits for child stdio to drain before the next guard", posix, (t) => {
  const f = fixture(t);
  const result = f.run(Buffer.from("complete\n"), { INPUT_DRAIN: "1" });
  assert.equal(readFileSync(f.marker, "utf8"), "drained");
  assert.match(result.stderr, /Missing baseline transition operation owner\./);
});

test(
  "captured input rejects an early reader close even with a successful hash reply",
  posix,
  (t) => {
    const f = fixture(t);
    for (const mode of ["1", "hold"]) {
      const result = f.run(Buffer.alloc(32 * 1024 * 1024, 0xa5), { INPUT_EARLY_CLOSE: mode });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /EPIPE/);
      assert.doesNotMatch(result.stderr, /Missing baseline transition operation owner\./);
    }
  },
);

test("captured input forwards successful Git diagnostics", posix, (t) => {
  const f = fixture(t);
  const result = f.run(Buffer.from("warning\n"), { INPUT_WARNING: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture Git hash warning/);
  assert.match(result.stderr, /Missing baseline transition operation owner\./);
});

test("captured input preserves spawn and Git failures", posix, (t) => {
  const f = fixture(t);
  for (const [overrides, message] of [
    [{ OPENCLAW_PR_GIT: join(f.root, "missing-git") }, /ENOENT/],
    [{ INPUT_GIT_FAILURE: "1" }, /fixture Git hash failure/],
  ]) {
    const result = f.run(Buffer.from("failure\n"), overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /Missing baseline transition operation owner\./);
  }
});

test("captured-input errors retain native process diagnostics", posix, async (t) => {
  for (const failure of ["git", "spawn", "input"]) {
    const removeProxy = failure === "spawn";
    const f = fixture(t);
    const bytes = failure === "input" ? Buffer.alloc(32 * 1024 * 1024, 0xa5) : Buffer.from("{}\n");
    writeFileSync(join(f.root, ".local/prepare-baseline.json"), bytes);
    f.git(["commit", "--allow-empty", "-qm", `Baseline-Refresh: ${oid(bytes)}`]);
    const anchor = f.git(["rev-parse", "HEAD"]);
    const env = {
      ...f.env,
      OPENCLAW_PR_GIT: f.proxy,
      ...(removeProxy
        ? { INPUT_REMOVE_PROXY: "1" }
        : failure === "input"
          ? { INPUT_EARLY_CLOSE: "hold", INPUT_EXPECTED_OID: oid(bytes) }
          : { INPUT_GIT_FAILURE: "1" }),
    };
    const script = `
import { baselineRefreshCandidate } from ${JSON.stringify(pathToFileURL(helper).href)};
try {
 await baselineRefreshCandidate({pr:42,head:${JSON.stringify(anchor)},anchor:${JSON.stringify(anchor)},incoming:${JSON.stringify(anchor)},bindingOid:${JSON.stringify(oid(bytes))}});
 throw new Error('expected native Git failure');
} catch(error) {
 const fields=['status','signal','stdout','stderr','output','code','errno','path','spawnargs'];
 process.stdout.write(JSON.stringify({
  ...Object.fromEntries(fields.map(key=>[key,error[key]])),
  cause: error.cause && {message:error.cause.message,signal:error.cause.signal}
 }));
}
`;
    const actual = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: f.root,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(actual.status, 0, actual.stderr);
    const observed = JSON.parse(actual.stdout);
    if (failure === "input") {
      assert.equal(observed.code, "EPIPE");
      assert.equal(observed.status, null);
      assert.equal(observed.signal, "SIGTERM");
      assert.equal(observed.cause.signal, "SIGTERM");
      assert.match(observed.cause.message, /Command failed/);
      assert.deepEqual(observed.stdout, Buffer.from(`${oid(bytes)}\n`).toJSON());
      assert.deepEqual(observed.stderr, Buffer.alloc(0).toJSON());
      continue;
    }
    let expected;
    try {
      execFileSync(f.proxy, ["hash-object", "--no-filters", "--stdin"], {
        cwd: f.root,
        env,
        input: bytes,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      expected = error;
    }
    assert.ok(expected);
    for (const key of ["status", "signal", "stdout", "stderr", "output"]) {
      assert.equal(JSON.stringify(observed[key]), JSON.stringify(expected[key]));
    }
    if (removeProxy) {
      assert.equal(observed.code, "ENOENT");
      assert.equal(observed.errno, expected.errno);
      assert.equal(observed.path, expected.path);
      assert.deepEqual(observed.spawnargs, expected.spawnargs);
    }
  }
});
