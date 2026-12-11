import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE = Object.freeze({
  version: "2026.12.8",
  commit: "d62c5728597f6dd708ac856b25befb3f62b1fca1",
  before: "8a0f76933b3075db9f720631376bb70f115fa4f6",
  url: "https://registry.npmjs.org/openclaw/-/openclaw-2026.12.8.tgz",
  bytes: 133272845,
  sha256: "b16421fb6e72dc5f26d7ac09abfc711dc06b06caef06bb2fba76d28535a47bc2",
  integrity:
    "sha512-2UpieT7ZfK0gd+hOV25iZeLU1m2+UN0DR0CZyZx28GfTdMK0Wel8326LGniwFp7bao5O+y1xQDCf6570oEB6EA==",
});
const GiB = 1024 ** 3;
const roles = {
  before: ["released-before-control", "published-failing-candidate"],
  candidate: ["corrected-candidate", "committed-hybrid-refusal"],
};
export function validateRoleReport(report, role) {
  const expected = roles[role];
  assert.ok(expected, "unknown proof role");
  assert.equal(report.success, true, "Vitest did not succeed");
  const assertions = report.testResults.flatMap((suite) => suite.assertionResults);
  const selected = assertions.filter((item) => expected.includes(item.title));
  assert.deepEqual(
    selected.map((item) => item.title).toSorted((a, b) => a.localeCompare(b)),
    expected.toSorted((a, b) => a.localeCompare(b)),
    "missing or duplicate required role",
  );
  for (const item of selected) {
    assert.equal(item.status, "passed", item.title);
  }
  assert.equal(
    assertions.some((item) => item.status === "failed"),
    false,
  );
  return selected.map(({ title, status }) => ({ title, status }));
}
export async function verifyReleasedArchive(file) {
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    bytes += chunk.length;
    assert.ok(bytes <= RELEASE.bytes, "released archive is oversized");
    sha256.update(chunk);
    sha512.update(chunk);
  }
  assert.equal(bytes, RELEASE.bytes);
  assert.equal(sha256.digest("hex"), RELEASE.sha256);
  assert.equal(`sha512-${sha512.digest("base64")}`, RELEASE.integrity);
  return { ...RELEASE, bytes };
}
export function checkFit({ platform, arch, memory, available, remaining }) {
  assert.equal(platform, "linux");
  assert.equal(arch, "x64");
  assert.ok(memory >= 14 * GiB, "host needs 14 GiB physical memory");
  assert.ok(available >= remaining + 2 * GiB, "complete private-copy route does not fit");
}
// No filesystem-wide delta is owned-allocation evidence. Until a complete
// allocation inventory is available, every backing filesystem retains the full
// remaining reservation, even after this route has written some of its files.
export function routeFilesystems(roots) {
  const filesystems = new Map();
  for (const root of roots) {
    const real = fs.realpathSync(root);
    const stat = fs.statSync(real);
    const space = fs.statfsSync(real);
    const available = space.bavail * space.bsize;
    const prior = filesystems.get(stat.dev);
    filesystems.set(stat.dev, {
      device: stat.dev,
      paths: [...(prior?.paths ?? []), real],
      available: Math.min(prior?.available ?? Infinity, available),
    });
  }
  return [...filesystems.values()];
}
export function checkRouteFit(roots, remaining = 22 * GiB) {
  const filesystems = routeFilesystems(roots);
  for (const filesystem of filesystems) {
    checkFit({
      platform: process.platform,
      arch: process.arch,
      memory: os.totalmem(),
      available: filesystem.available,
      remaining,
    });
  }
  return filesystems.map((filesystem) => Object.assign(filesystem, { remaining }));
}
export function operationBudget(workDeadline, cleanup = false, now = Date.now()) {
  const deadlineAt = workDeadline + (cleanup ? 120_000 : 0);
  // 5s qualification, 10s managed-child settlement, 15s scope settlement,
  // and 5s scheduling/publication margin. Late entry cannot reset any part.
  assert.ok(
    Number.isSafeInteger(deadlineAt) && deadlineAt - now > 35_000,
    "insufficient complete settlement budget",
  );
  return { deadlineAt, executionDeadline: deadlineAt - 30_000 };
}

function git(root, ...args) {
  const remaining = Number(process.env.RELEASED_WRITER_DEADLINE) * 1000 - Date.now();
  assert.ok(remaining > 0, "source qualification deadline expired");
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: Math.min(30_000, remaining),
    killSignal: "SIGKILL",
  }).trim();
}
export function verifyGuest(output, role) {
  assert.ok(roles[role]);
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  const memoryMax = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
  const pidsMax = fs.readFileSync("/sys/fs/cgroup/pids.max", "utf8").trim();
  assert.equal(memoryMax, String(12 * GiB));
  assert.equal(pidsMax, "2048");
  assert.deepEqual(Object.keys(os.networkInterfaces()), ["lo"]);
  fs.writeFileSync(
    path.join(output, `${role}-kernel.json`),
    JSON.stringify({
      memoryMax,
      pidsMax,
      cgroup: fs.readFileSync("/proc/self/cgroup", "utf8"),
      networkInterfaces: Object.keys(os.networkInterfaces()),
    }) + "\n",
    { flag: "wx" },
  );
}
async function main() {
  const { runManagedCommand } = await import("../lib/managed-child-process.mts");
  const source = fs.realpathSync(process.env.RELEASED_WRITER_SOURCE_ROOT);
  const before = fs.realpathSync(process.env.RELEASED_WRITER_BEFORE_ROOT);
  const work = fs.realpathSync(process.env.RELEASED_WRITER_WORK_ROOT);
  const output = fs.realpathSync(process.env.RELEASED_WRITER_OUTPUT);
  const head = process.env.RELEASED_WRITER_SOURCE_SHA;
  assert.match(head, /^[a-f0-9]{40}$/u);
  assert.equal(git(source, "rev-parse", "HEAD"), head);
  assert.equal(git(before, "rev-parse", "HEAD"), RELEASE.before);
  assert.equal(git(source, "status", "--porcelain"), "");
  assert.equal(git(before, "status", "--porcelain"), "");
  assert.notEqual(source, before);
  assert.equal(before, path.join(source, ".artifacts/released-writer-before"));
  const deadline = Number(process.env.RELEASED_WRITER_DEADLINE) * 1000;
  assert.ok(
    Number.isSafeInteger(deadline) && deadline > Date.now() && deadline - Date.now() <= 17400_000,
  );
  const growthUpper = 22 * GiB;
  const allocationRoots = [source, before, work, output, os.tmpdir(), os.homedir(), "/"];
  const env = Object.fromEntries(
    [
      "PATH",
      "HOME",
      "TMPDIR",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "DOCKER_HOST",
      "GITHUB_ACTIONS",
      "RUNNER_TEMP",
    ]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
  Object.assign(env, {
    CI: "1",
    OPENCLAW_VITEST_WORKER_CACHE: "1",
    NODE_OPTIONS: "--max-old-space-size=3072",
    npm_config_registry: "https://registry.npmjs.org",
    npm_config_userconfig: path.join(work, "empty.npmrc"),
    npm_config_cache: path.join(work, "npm-cache"),
    DOCKER_HOST: process.env.DOCKER_HOST || "unix:///var/run/docker.sock",
  });
  assert.match(env.DOCKER_HOST, /^unix:\/\//u, "hosted Docker must use a local daemon");
  assert.ok(
    fs.statSync(env.DOCKER_HOST.slice(7)).isSocket(),
    "Docker endpoint is not a local socket",
  );
  fs.writeFileSync(env.npm_config_userconfig, "", { flag: "wx", mode: 0o600 });
  const receipts = [];
  const save = (name, value) =>
    fs.writeFileSync(path.join(output, name), `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
    });
  const fit = () => {
    const filesystems = checkRouteFit(allocationRoots, growthUpper);
    assert.ok(Date.now() < deadline, "released-writer cell expired");
    return filesystems;
  };
  async function run(label, bin, args, cwd = source, extra = {}, cleanup = false) {
    const budget = operationBudget(deadline, cleanup);
    if (!cleanup) {
      fit();
    }
    const log = path.join(output, `${label}.log`);
    const fd = fs.openSync(log, "wx", 0o600);
    const abort = new AbortController();
    const timer = setInterval(() => {
      try {
        if (!cleanup) {
          fit();
        }
        assert.ok(fs.fstatSync(fd).size <= 64 * 1024 ** 2, "raw output exceeds 64 MiB");
      } catch (error) {
        abort.abort(error);
      }
    }, 500);
    let status;
    const at = Date.now();
    try {
      status = await runManagedCommand({
        bin,
        args,
        cwd,
        env: {
          ...env,
          ...extra,
          RELEASED_WRITER_SETTLEMENT_DEADLINE: String(Math.floor(budget.executionDeadline / 1000)),
        },
        stdio: ["ignore", fd, fd],
        memoryLimitBytes: label.endsWith("-proof") || cleanup ? 512 * 1024 ** 2 : 12 * GiB,
        timeoutMs: Math.max(1, budget.executionDeadline - Date.now()),
        deadlineAt: budget.deadlineAt,
        signal: abort.signal,
        requireProcessTreeExit: true,
        waitForCleanupRelease: true,
      });
      assert.equal(status, 0, `${label} failed; see ${log}`);
    } finally {
      clearInterval(timer);
      const bytes = fs.fstatSync(fd).size;
      fs.closeSync(fd);
      receipts.push({
        label,
        bin,
        args,
        cwd,
        status: status ?? null,
        elapsedMs: Date.now() - at,
        deadlineAt: budget.deadlineAt,
        settlement: status === undefined ? "failed-or-unconfirmed" : "joined",
        bytes,
      });
      fs.writeFileSync(
        path.join(output, "commands.json"),
        `${JSON.stringify(receipts, null, 2)}\n`,
      );
    }
  }
  fit();
  save("source.json", {
    head,
    before: RELEASE.before,
    sourceTree: git(source, "rev-parse", "HEAD^{tree}"),
    beforeTree: git(before, "rev-parse", "HEAD^{tree}"),
    platform: process.platform,
    arch: process.arch,
    memory: os.totalmem(),
    filesystems: fit(),
    growthUpper,
    deadline,
  });
  await run("docker-info", "docker", ["info", "--format", "{{json .}}"]);
  const dockerInfo = JSON.parse(fs.readFileSync(path.join(output, "docker-info.log"), "utf8"));
  // The ordinary overlay2 driver keeps the daemon-owned image/build graph in
  // DockerRootDir. An external snapshotter needs its actual backing-root join.
  assert.equal(dockerInfo.Driver, "overlay2", "unbound Docker snapshotter backing store");
  assert.ok(path.isAbsolute(dockerInfo.DockerRootDir));
  allocationRoots.push(fs.realpathSync(dockerInfo.DockerRootDir));
  save("allocation-filesystems.json", {
    dockerRoot: dockerInfo.DockerRootDir,
    driver: dockerInfo.Driver,
    credit: 0,
    filesystems: fit(),
  });
  await run("release-pack", "npm", [
    "pack",
    RELEASE.url,
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    work,
  ]);
  const archive = path.join(work, `openclaw-${RELEASE.version}.tgz`);
  save("release-archive.json", await verifyReleasedArchive(archive));
  const released = path.join(work, "released");
  fs.mkdirSync(released);
  for (const name of ["package.json", "package-lock.json"]) {
    fs.copyFileSync(
      path.join(source, "test/fixtures/released-writer-2026.12.8", name),
      path.join(released, name),
      fs.constants.COPYFILE_EXCL,
    );
  }
  assert.equal(
    createHash("sha256")
      .update(fs.readFileSync(path.join(released, "package-lock.json")))
      .digest("hex"),
    "19c978bd9c0da499088d6864e7883d5864ab45f0e918f8717e8f1fe3d51a42b2",
  );
  await run("release-install", "npm", [
    "ci",
    "--prefix",
    released,
    "--omit=dev",
    "--ignore-scripts=false",
    "--no-fund",
    "--no-audit",
  ]);
  await run("release-inventory", "npm", ["ls", "--prefix", released, "--all", "--json"]);
  const image = `openclaw-released-writer:${head}`;
  await run("image", "bash", [
    "scripts/e2e/released-writer-compatibility-docker.sh",
    "build",
    image,
  ]);
  const overlay = [
    "src/state/released-writer-compatibility.integration.test.ts",
    "test/helpers/released-writer-package.mjs",
  ];
  for (const name of overlay) {
    const bytes = fs.readFileSync(path.join(source, name));
    fs.mkdirSync(path.dirname(path.join(before, name)), { recursive: true });
    fs.writeFileSync(path.join(before, name), bytes);
  }
  save(
    "before-overlay.json",
    overlay.map((name) => ({
      name,
      sha256: createHash("sha256")
        .update(fs.readFileSync(path.join(before, name)))
        .digest("hex"),
    })),
  );
  for (const [role, root] of [
    ["before", before],
    ["candidate", source],
  ]) {
    const privateStore = path.join(work, "private-pnpm-store");
    await run(
      `${role}-install`,
      "pnpm",
      [
        "install",
        "--frozen-lockfile",
        "--config.ignore-scripts=false",
        "--config.engine-strict=false",
        "--config.enable-pre-post-scripts=true",
        "--config.side-effects-cache=true",
        `--store-dir=${privateStore}`,
        "--package-import-method=clone-or-copy",
        "--prefer-offline",
      ],
      root,
    );
    await run(
      `${role}-inventory`,
      "pnpm",
      ["list", "--recursive", "--depth", "Infinity", "--json"],
      root,
    );
    await run(
      `${role}-prepare`,
      process.execPath,
      ["scripts/prepare-vitest-runtime.mjs", "--require-current-head", "--with-ai-package"],
      root,
    );
    assert.equal(
      git(root, "diff", "HEAD", "--name-only"),
      "",
      "installation changed committed source",
    );
    for (const stamp of [".buildstamp", ".runtime-postbuildstamp"]) {
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(root, "dist", stamp), "utf8")).head,
        role === "before" ? RELEASE.before : head,
      );
      fs.copyFileSync(
        path.join(root, "dist", stamp),
        path.join(output, `${role}-${stamp.slice(1)}.json`),
        fs.constants.COPYFILE_EXCL,
      );
    }
    let proofFailure;
    try {
      await run(
        `${role}-proof`,
        "bash",
        [
          "scripts/e2e/released-writer-compatibility-docker.sh",
          "run",
          image,
          root,
          released,
          output,
          role,
        ],
        source,
        { RELEASED_WRITER_DEADLINE: String(deadline / 1000) },
      );
    } catch (error) {
      proofFailure =
        error instanceof Error
          ? error
          : new Error("Released-writer proof failed", { cause: error });
    }
    try {
      await run(
        `${role}-settle`,
        "bash",
        ["scripts/e2e/released-writer-compatibility-docker.sh", "settle", image, output, role],
        source,
        {},
        true,
      );
    } catch (error) {
      save(`${role}-settlement-unconfirmed.json`, {
        cleanupDeadline: deadline + 120_000,
        at: Date.now(),
        reason: String(error),
        priorFailure: proofFailure?.message ?? null,
        containerAbsenceConfirmed: false,
      });
      throw error;
    }
    if (proofFailure !== undefined) {
      throw proofFailure;
    }
    const report = JSON.parse(fs.readFileSync(path.join(output, `${role}.json`), "utf8"));
    save(`${role}-verified.json`, {
      head: git(root, "rev-parse", "HEAD"),
      roles: validateRoleReport(report, role),
    });
    if (role === "before") {
      fs.rmSync(before, { recursive: true });
      allocationRoots.splice(allocationRoots.indexOf(before), 1);
    }
  }
  save("result.json", {
    source: head,
    release: RELEASE,
    roles: Object.values(roles).flat(),
    completed: true,
    commands: receipts,
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "verify-guest") {
    verifyGuest(process.argv[3], process.argv[4]);
  } else {
    await main();
  }
}
