import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { mockSiblingSystemdGateway } from "../daemon/managed-gateway-sibling.test-support.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import * as serviceConversion from "./convert-service.js";
import { prepareAhead } from "./prepare-ahead.js";
import { bin, executable, node, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { acquireUpdateLock, readTrial, resolvePrefix } from "./store.js";
import * as targets from "./target.js";

const exec = promisify(execFile);
const log = vi.fn();
let registry: Server;
let runningRoot: string;
let patch = 0;
let version: string;

async function writePackage(dir: string, packageVersion: string, check: object) {
  await fs.mkdir(path.join(dir, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "openclaw", type: "module", version: packageVersion }),
  );
  await fs.writeFile(
    path.join(dir, "dist", "build-info.json"),
    JSON.stringify({ buildId: `build-${packageVersion}` }),
  );
  for (const name of ["entry.js", "index.js", "check-release-x.mjs", "gateway-trial-x.mjs"]) {
    await fs.writeFile(path.join(dir, "dist", name), "");
  }
  await fs.writeFile(
    path.join(dir, "openclaw.mjs"),
    `console.log(${JSON.stringify(JSON.stringify(check))});`,
  );
}

async function publish(check: object = { ok: true, surfaces: [] }) {
  const source = path.join(root, "packed", "package");
  await writePackage(source, version, check);
  const archive = path.join(root, "candidate.tgz");
  await exec("tar", ["-czf", archive, "-C", path.dirname(source), "package"]);
  const bytes = await fs.readFile(archive);
  registry = createServer((request, response) => {
    if (request.url?.endsWith(".tgz")) {
      response.end(bytes);
      return;
    }
    const { port } = registry.address() as AddressInfo;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name: "openclaw",
        "dist-tags": { latest: version },
        versions: {
          [version]: {
            name: "openclaw",
            version,
            dist: {
              tarball: `http://127.0.0.1:${port}/openclaw.tgz`,
              integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
            },
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => {
    registry.listen(0, "127.0.0.1", resolve);
  });
  const { port } = registry.address() as AddressInfo;
  vi.stubEnv("npm_config_registry", `http://127.0.0.1:${port}/`);
}

const closeRegistry = () =>
  new Promise((resolve) => {
    registry.close(resolve);
    registry.closeAllConnections();
  });

const prepare = (signal = new AbortController().signal) =>
  prepareAhead(version, { runningRoot, signal, log });

async function update(timeoutMs?: number) {
  openOpenClawStateDatabase({ env: process.env });
  const { runId } = await createUpdateRunAsync({
    trigger: "campaign",
    before: { version: "2026.11.1" },
  });
  const outcome = await prepareUpdate({
    runId,
    runningRoot,
    runningVersion: "2026.11.1",
    channel: "stable",
    tag: version,
    node,
    timeoutMs,
  });
  const run = await getUpdateRunAsync(runId);
  const steps = run?.steps.map(({ step }) => step).filter((step) => step.startsWith("prepare:"));
  return { outcome, steps, installed: steps?.includes("prepare:install") };
}

const releases = async () =>
  (await fs.readdir(path.join(resolvePrefix(), "releases")).catch(() => [])).filter(
    (name) => name !== ".trial",
  );

beforeEach(async () => {
  version = `2099.1.${++patch}`;
  log.mockClear();
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("npm_config_cache", path.join(root, "npm-cache"));
  vi.stubEnv("npm_config_userconfig", path.join(root, "npmrc"));
  await fs.symlink(requireNodeTool("npm"), path.join(bin, "npm"));
  runningRoot = path.join(root, "global", "node_modules", "openclaw");
  await writePackage(runningRoot, "2026.11.1", {});
  vi.spyOn(serviceConversion, "stageReleaseService").mockResolvedValue(undefined);
  vi.spyOn(targets, "resolveTarget").mockImplementation(async () => ({
    kind: "package",
    version,
    spec: `openclaw@${version}`,
    engines: {},
  }));
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  await closeRegistry();
});

it.each(["finished", "unfinished"])(
  "applies a release whose preparation is %s without installing it again",
  async (progress) => {
    await publish();
    const preparation = prepare();
    if (progress === "finished") {
      await preparation;
      expect(await releases()).toEqual(["prepared"]);
      expect(await readTrial()).toBeNull();
    }
    const { outcome, installed } = await update();
    expect(outcome).toMatchObject({ status: "pending" });
    expect(installed).toBe(false);
    const [id, ...others] = await releases();
    expect(others).toEqual([]);
    expect(id).not.toBe("prepared");
    expect(await readTrial()).toMatchObject({
      phase: "pending",
      target: path.join("releases", id!, "openclaw"),
    });
  },
);

it("needs no room for a second copy of a prepared release", async () => {
  await publish();
  await prepare();
  const disk = Object.assign(await fs.statfs(root), { bavail: 100, bsize: 1024 * 1024 });
  vi.spyOn(fs, "statfs").mockResolvedValue(disk);
  expect((await update()).outcome).toMatchObject({ reason: "insufficient-install-space" });
  disk.bavail = 1000;
  const { outcome, installed } = await update();
  expect(outcome).toMatchObject({ status: "pending" });
  expect(installed).toBe(false);
});

it("prepares a version once", async () => {
  await publish();
  await Promise.all([prepare(), prepare()]);
  await prepare();
  expect(await releases()).toEqual(["prepared"]);
  expect(log).toHaveBeenCalledOnce();
});

it("prepares neither for a Nix installation nor the version already running", async () => {
  await publish();
  vi.stubEnv("IN_NIX_SHELL", "pure");
  await expect(prepare()).rejects.toThrow("belongs to Nix");
  version = VERSION;
  await prepare();
  expect(await releases()).toEqual([]);
});

it.runIf(process.platform === "linux")(
  "does not prepare an installation it may not update",
  async () => {
    await publish();
    await fs.chmod(runningRoot, 0o555);
    try {
      await prepare();
    } finally {
      await fs.chmod(runningRoot, 0o755);
    }
    expect(await releases()).toEqual([]);
    version = `2099.1.${++patch}`;
    await fs.writeFile(path.join(bin, "pacman"), "#!/bin/sh\necho openclaw\n", { mode: 0o755 });
    await expect(prepare()).rejects.toThrow("installed by pacman");
    expect(await releases()).toEqual([]);
  },
);

it.each([
  ["collected", (prepared: string) => fs.rm(prepared, { recursive: true })],
  [
    "incomplete",
    (prepared: string) => fs.rm(path.join(prepared, "openclaw", "dist"), { recursive: true }),
  ],
  [
    "another version",
    (prepared: string) => writePackage(path.join(prepared, "openclaw"), "2026.11.30", {}),
  ],
])("installs the release when its prepared copy was %s", async (_state, change) => {
  await publish();
  await prepare();
  const prepared = path.join(resolvePrefix(), "releases", "prepared");
  await change(prepared);
  const rm = fs.rm;
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === prepared) {
      throw new Error("EBUSY: a file is open");
    }
    await rm(target, options);
  });
  const { outcome, installed } = await update();
  expect(outcome).toMatchObject({ status: "pending" });
  expect(installed).toBe(true);
  expect((await readTrial())?.target).not.toContain("prepared");
});

it("removes a prepared release that fails its check when applied", async () => {
  await publish({ ok: false, surfaces: [], reason: "fixture refusal" });
  await prepare();
  expect(await releases()).toEqual(["prepared"]);
  const { outcome, installed } = await update();
  expect(outcome).toMatchObject({ status: "failed", reason: "release-check-failed" });
  expect(installed).toBe(false);
  expect(await releases()).toEqual([]);
  expect(await readTrial()).toBeNull();
});

it("tries a failed preparation only once, and the update installs the release", async () => {
  await publish();
  const reachable = process.env.npm_config_registry;
  vi.stubEnv("npm_config_registry", "http://127.0.0.1:1/");
  vi.stubEnv("npm_config_fetch_retries", "0");
  await expect(prepare()).rejects.toThrow("127.0.0.1:1");
  expect(await releases()).toEqual([]);
  vi.stubEnv("npm_config_registry", reachable);
  await prepare();
  expect(await releases()).toEqual([]);
  const { outcome, installed } = await update();
  expect(outcome).toMatchObject({ status: "pending" });
  expect(installed).toBe(true);
});

it("ends an update whose deadline passes while it waits for a preparation", async () => {
  await publish();
  registry.removeAllListeners("request");
  const stop = new AbortController();
  const preparation = prepare(stop.signal);
  const { outcome, steps } = await update(4000);
  expect(outcome).toMatchObject({ status: "failed", reason: "timeout" });
  expect(steps).toEqual([]);
  stop.abort();
  await expect(preparation).rejects.toThrow();
});

it("prepares with Bun when the Gateway runs on Bun", async () => {
  await publish();
  const installs = path.join(root, "bun-installs");
  const bun = await executable(
    "bun",
    `[ "$1" = install ] && { echo "$@" >> "${installs}"; exit; }\nexec "${node}" "$@"`,
    "/bin/sh",
  );
  const { execPath } = process;
  process.execPath = bun;
  await prepare().finally(() => {
    process.execPath = execPath;
  });
  expect(await fs.readFile(installs, "utf8")).toBe("install --trust\n");
  expect(await update()).toMatchObject({ outcome: { status: "pending" }, installed: false });
});

it("keeps one prepared release and clears what a killed Gateway left", async () => {
  await publish();
  const dir = path.join(resolvePrefix(), "releases");
  await writePackage(path.join(dir, "prepared", "openclaw"), "2026.11.30", {});
  await fs.mkdir(path.join(dir, ".staging-prepared", "npm-prefix"), { recursive: true });
  await fs.mkdir(path.join(dir, ".staging-of-an-update"));
  const running = await acquireUpdateLock({ runId: "running", deadlineMs: 1000 });
  await expect(prepare()).rejects.toThrow("Another update is already running.");
  expect(await releases()).toContain("prepared");
  await (running.acquired && running.release());
  version = `2099.1.${++patch}`;
  await closeRegistry();
  await publish();
  await prepare();
  expect((await releases()).toSorted()).toEqual([".staging-of-an-update", "prepared"]);
  const manifest = await fs.readFile(
    path.join(dir, "prepared", "openclaw", "package.json"),
    "utf8",
  );
  expect(JSON.parse(manifest)).toMatchObject({ version });
});

it.runIf(process.platform === "linux")(
  "does not prepare or use up a release while a sibling Gateway runs from the slot",
  async () => {
    await publish();
    await prepare();
    const prefix = resolvePrefix();
    const dir = path.join(prefix, "releases");
    runningRoot = path.join(dir, "serving", "openclaw");
    await writePackage(runningRoot, "2026.11.1", {});
    await fs.symlink(runningRoot, path.join(prefix, "openclaw"));
    mockSiblingSystemdGateway({ prefix, unitDir: path.join(root, "units") });
    expect((await update()).outcome).toMatchObject({
      status: "failed",
      reason: "runtime-artifact-publication",
    });
    expect(await releases()).toContain("prepared");
    version = `2099.1.${++patch}`;
    await expect(prepare()).rejects.toThrow('Gateway "sibling" still uses this installation.');
    expect((await releases()).toSorted()).toEqual(["prepared", "serving"]);
  },
);

it("stops looking up the version when the Gateway stops", async () => {
  await publish();
  vi.mocked(targets.resolveTarget).mockRestore();
  const signals: unknown[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    signals.push(init.signal);
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });
  const stop = new AbortController();
  const preparation = prepare(stop.signal);
  await vi.waitFor(() => expect(signals).toHaveLength(1), 20_000);
  stop.abort();
  await expect(preparation).rejects.toThrow();
  vi.unstubAllGlobals();
});

it("stops preparing when the Gateway stops, and the update installs the release", async () => {
  await publish();
  const stop = new AbortController();
  const preparation = prepare(stop.signal);
  await vi.waitFor(async () => expect(await releases()).toHaveLength(1), 20_000);
  stop.abort();
  await expect(preparation).rejects.toThrow();
  expect(await releases()).toEqual([]);
  expect(await update()).toMatchObject({ outcome: { status: "pending" }, installed: true });
});
