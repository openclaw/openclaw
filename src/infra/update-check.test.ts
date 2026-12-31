import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as processExec from "../process/exec.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { useMockHttp } from "../test-utils/mock-http.js";
import { createCommandResult } from "../test-utils/process-result.js";
import * as executablePath from "./executable-path.js";
import {
  createNpmMetadataCommandRunner,
  fetchNpmPackageTargetStatus,
  type NpmMetadataCommandRunner,
} from "./update-check-package-target.js";
import {
  checkUpdateStatus,
  formatGitInstallLabel,
  resolveExtendedStablePackage,
  resolveNpmChannelTag,
} from "./update-check.js";

const mockHttp = useMockHttp();
const registryUrl = (target: string) => `https://registry.npmjs.org/openclaw/${target}`;
function registryReply(target: string, reply: Parameters<typeof mockHttp.intercept>[0]["reply"]) {
  mockHttp.intercept({ url: registryUrl(target), reply });
}
const packageTarget = (options: Parameters<typeof fetchNpmPackageTargetStatus>[0]) =>
  fetchNpmPackageTargetStatus({ timeoutMs: 1000, ...options });
const registryStatus = (options: Partial<Parameters<typeof checkUpdateStatus>[0]>) =>
  checkUpdateStatus({ root: null, includeRegistry: true, timeoutMs: 1000, ...options });
const extendedStable = (
  options: Partial<Parameters<typeof resolveExtendedStablePackage>[0]> = {},
) => resolveExtendedStablePackage({ installKind: "package", timeoutMs: 1000, ...options });
const commandResult = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });
const legacySchemaVersions = { state: 1, agent: 1 };
const packageMetadata = (version: string, node = ">=22.19.0") => ({
  version,
  engines: { node },
});
const packageDocument = JSON.stringify({
  name: "openclaw",
  "dist-tags": { latest: "2026.6.6" },
  versions: { "2026.6.6": { name: "openclaw", ...packageMetadata("2026.6.6") } },
});
const expectedMetadata = (
  version: string,
  nodeEngine = ">=22.19.0",
  schemaVersions = legacySchemaVersions,
) => ({ version, nodeEngine, schemaVersions });
function expectPackageError(
  result: Awaited<ReturnType<typeof packageTarget>>,
  error: string | string[],
) {
  expect(result).toMatchObject({ version: null, nodeEngine: null });
  if (typeof error === "string") {
    expect(result.error).toBe(error);
  } else {
    for (const fragment of error) {
      expect(result.error).toContain(fragment);
    }
  }
}

const writeJson = (file: string, value: object) => fs.writeFile(file, JSON.stringify(value));

it.each([
  {
    name: "extended-stable verification",
    run: async () => {
      const result = await resolveExtendedStablePackage({ installKind: "package", env: {} });
      return result.status === "resolved" ? result.version : null;
    },
  },
  {
    name: "update status",
    run: async () =>
      (await checkUpdateStatus({ root: null, includeRegistry: true })).registry?.latestVersion,
  },
])("allows slow registry metadata for $name", async ({ run }) => {
  vi.spyOn(processExec, "runCommandWithTimeout").mockRejectedValue(new Error("spawn npm ENOENT"));
  const requested = Promise.withResolvers<void>();
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (_input, init) => {
      const signal = init?.signal;
      if (!signal) {
        throw new Error("Registry request has no watchdog");
      }
      return await new Promise<Response>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(new Error("Registry request aborted"));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve(Response.json({ version: "2026.8.33" }));
        }, 299_000);
        signal.addEventListener("abort", abort, { once: true });
        requested.resolve();
      });
    }),
  );
  const result = run();
  await requested.promise;
  await vi.advanceTimersByTimeAsync(598_000);
  await expect(result).resolves.toBe("2026.8.33");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  { version: "2026.7.1", packageName: "@example/openclaw", expected: undefined },
  { version: "2026.7.1", schemaVersions: null, expected: undefined },
])(
  "retains shipped legacy schema limits across metadata readers: $version $packageName $schemaVersions",
  async ({ version, packageName = "openclaw", schemaVersions, expected }) => {
    const manifest = {
      name: packageName,
      version,
      ...(schemaVersions === undefined ? {} : { openclaw: { schemaVersions } }),
    };
    expect(parsePackageOpenClawSchemaVersions(manifest)).toEqual(expected);
    mockHttp.intercept({
      url: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/${version}`,
      reply: { json: manifest },
    });
    const registry = await fetchNpmPackageTargetStatus({ target: version, packageName });
    const npm = await fetchNpmPackageTargetStatus({
      target: version,
      spec: `${packageName}@${version}`,
      runCommand: async () =>
        commandResult({
          version,
          ...(schemaVersions === undefined ? {} : { "openclaw.schemaVersions": schemaVersions }),
        }),
    });
    expect(registry.schemaVersions).toEqual(expected);
    expect(npm.schemaVersions).toEqual(expected);
  },
);

it.each([
  ["v2026.12.21-beta.1+build.2", "2026.12.21-beta.1%2Bbuild.2"],
  ["vnext", "vnext"],
  ["v1.2.3-a.tgz", "v1.2.3-a.tgz"],
])("strips the v prefix only from exact registry versions (%s)", async (target, expected) => {
  registryReply(expected, { json: { version: "2026.12.21" } });
  await expect(packageTarget({ target })).resolves.toMatchObject({ version: "2026.12.21" });
});

it("reads the target's unpacked size from both metadata readers", async () => {
  mockHttp.intercept({
    url: "https://registry.npmjs.org/openclaw/2026.11.9",
    reply: { json: { name: "openclaw", version: "2026.11.9", dist: { unpackedSize: 275525970 } } },
  });
  const registry = await fetchNpmPackageTargetStatus({ target: "2026.11.9" });
  const npm = await fetchNpmPackageTargetStatus({
    target: "2026.11.9",
    runCommand: async () => commandResult({ version: "2026.11.9", "dist.unpackedSize": 275525970 }),
  });
  expect(registry.unpackedSize).toBe(275525970);
  expect(npm.unpackedSize).toBe(275525970);
});

it("normalizes npm 12 singleton-array metadata", async () => {
  const schemaVersions = { state: 3, agent: 11 };
  const runCommand = async () =>
    commandResult([
      {
        ...packageMetadata("2026.7.1", ">=22.22.3"),
        openclaw: { schemaVersions },
      },
    ]);

  await expect(packageTarget({ target: "latest", runCommand })).resolves.toEqual(
    expectedMetadata("2026.7.1", ">=22.22.3", schemaVersions),
  );
});

it("checks package status through the registry npm is configured to use", async () => {
  await using mirror = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(packageDocument);
  });
  await new Promise<void>((resolve) => {
    mirror.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mirror.address() as AddressInfo;
  vi.stubEnv("npm_config_registry", `http://127.0.0.1:${port}/`);

  const { registry } = await checkUpdateStatus({ root: null, includeRegistry: true });

  expect(registry).toMatchObject({ latestVersion: "2026.6.6" });
  expect(registry?.error).toBeUndefined();
});

it.each([
  { status: 401, expected: /^npm view failed: E401$/u },
  { status: 404, expected: /^npm view failed: E404$/u },
  { status: 503, expected: /^npm view failed: E503$/u },
  { status: "timeout", expected: /^TimeoutError: request timed out$/u },
  { status: "unknown host", expected: /^npm view failed: (?:ENOTFOUND|EAI_AGAIN)$/u },
])("keeps private registry details out of a $status failure", async ({ status, expected }) => {
  let requests = 0;
  await using mirror = http.createServer((_req, res) => {
    requests += 1;
    if (typeof status === "number") {
      res.statusCode = status;
      res.end();
    }
  });
  await new Promise<void>((resolve) => {
    mirror.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mirror.address() as AddressInfo;
  const host = status === "unknown host" ? "registry.invalid" : `127.0.0.1:${port}`;
  vi.stubEnv("npm_config_registry", `http://mirror-user:mirror-token@${host}/`);
  const timeoutMs = status === "timeout" ? 3000 : undefined;

  const { registry } = await checkUpdateStatus({ root: null, includeRegistry: true, timeoutMs });
  const background = await resolveNpmChannelTag({ channel: "stable", timeoutMs });
  mirror.closeAllConnections();

  for (const result of [registry, background]) {
    expect(result?.error).toMatch(expected);
    expect(JSON.stringify(result)).not.toMatch(
      /mirror-user|mirror-token|registry\.invalid|127\.0/u,
    );
  }
  expect(requests).toBe(status === "unknown host" ? 0 : 2);
});

it("stops the npm lookup when the caller cancels", async () => {
  const requested = Promise.withResolvers<void>();
  await using mirror = http.createServer(() => requested.resolve());
  await new Promise<void>((resolve) => {
    mirror.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mirror.address() as AddressInfo;
  vi.stubEnv("npm_config_registry", `http://127.0.0.1:${port}/`);
  const controller = new AbortController();

  const status = checkUpdateStatus({
    root: null,
    includeRegistry: true,
    signal: controller.signal,
  });
  await requested.promise;
  controller.abort(new Error("Gateway stopping"));

  await expect(status).rejects.toThrow("Gateway stopping");
  mirror.closeAllConnections();
});

it.each([
  { name: "the public registry", reply: { stdout: "https://registry.npmjs.org/\n" }, npm: false },
  { name: "public with capitals", reply: { stdout: "https://Registry.NPMJS.org\n" }, npm: false },
  { name: "a mirror", reply: { stdout: "https://mirror.test/npm/\n" }, npm: true },
  { name: "another path", reply: { stdout: "https://registry.npmjs.org/team/\n" }, npm: true },
  { name: "another port", reply: { stdout: "https://registry.npmjs.org:8443/\n" }, npm: true },
  { name: "a user name", reply: { stdout: "https://me@registry.npmjs.org/\n" }, npm: true },
  {
    name: "a registry with credentials",
    reply: {
      code: 1,
      stderr: "npm error The registry option is protected, and cannot be retrieved in this way",
    },
    npm: true,
  },
  { name: "an empty answer", reply: { stdout: "\n" }, npm: false },
  { name: "a failed question", reply: { code: 1, stderr: "npm error broken" }, npm: false },
  { name: "a timeout", reply: { code: null, termination: "timeout" as const }, npm: false },
  { name: "npm that cannot start", reply: undefined, npm: false },
])("asks once and picks the beta lookup for $name", async ({ reply, npm }) => {
  const commands: string[][] = [];
  vi.spyOn(executablePath, "isExecutableFile").mockReturnValue(true);
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
    commands.push(argv.slice(argv.findIndex((arg) => arg === "config" || arg === "view")));
    if (argv.includes("view")) {
      return createCommandResult({ stdout: JSON.stringify({ version: "2026.6.8" }) });
    }
    if (!reply) {
      throw new Error("spawn npm ENOENT");
    }
    return createCommandResult(reply);
  });
  const fetch = vi.fn(async () => Response.json({ version: "2026.6.8" }));
  vi.stubGlobal("fetch", fetch);

  const result = await resolveNpmChannelTag({ channel: "beta", timeoutMs: 1000 });

  expect(result).toMatchObject({ version: "2026.6.8" });
  expect(commands.filter(([command]) => command === "config")).toHaveLength(1);
  expect(commands.filter(([command]) => command === "view")).toHaveLength(npm ? 2 : 0);
  expect(fetch).toHaveBeenCalledTimes(npm ? 0 : 2);
});

it.skipIf(process.versions.bun)("checks the public registry when npm is missing", async () => {
  vi.spyOn(executablePath, "isExecutableFile").mockReturnValue(false);
  registryReply("latest", { json: { version: "2026.6.7" } });

  const { registry } = await checkUpdateStatus({ root: null, includeRegistry: true });

  expect(registry?.latestVersion).toBe("2026.6.7");
});

it("uses npm global scope, user config auth, and ignores project npmrc for real metadata", async () => {
  await withTestDir({ prefix: "openclaw-update-check-npm-view-" }, async (base) => {
    const requests: Array<{ url: string; authorization?: string }> = [];
    await using server = http.createServer((req, res) => {
      requests.push({
        url: req.url ?? "",
        authorization: req.headers.authorization,
      });
      res.setHeader("content-type", "application/json");
      res.end(packageDocument);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const registry = `http://127.0.0.1:${address.port}/user/`;
    const project = path.join(base, "project");
    const home = path.join(base, "home");
    const userConfig = path.join(home, ".npmrc");
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(project, ".npmrc"), "registry=http://127.0.0.1:9/project/\n");
    await fs.writeFile(
      userConfig,
      [`registry=${registry}`, `//127.0.0.1:${address.port}/user/:_authToken=test-token`].join(
        "\n",
      ),
    );

    await expect(
      fetchNpmPackageTargetStatus({
        target: "latest",
        command: "npm",
        timeoutMs: 10_000,
        cwd: project,
        env: {
          ...process.env,
          HOME: home,
          NPM_CONFIG_USERCONFIG: userConfig,
        },
      }),
    ).resolves.toEqual(expectedMetadata("2026.6.6"));

    expect(requests.some((request) => request.url.startsWith("/user/openclaw"))).toBe(true);
    expect(requests.some((request) => request.url.startsWith("/project/"))).toBe(false);
    expect(requests.some((request) => request.authorization === "Bearer test-token")).toBe(true);
  });
});

it("uses the offline npm cache only for pinned versions", async () => {
  await withTestDir({ prefix: "openclaw-update-check-offline-" }, async (base) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      npm_config_cache: path.join(base, "npm-cache"),
      npm_config_fetch_retries: "0",
      npm_config_userconfig: path.join(base, "npmrc"),
    };
    {
      await using server = http.createServer((_request, response) => {
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "public, max-age=300",
        });
        response.end(packageDocument);
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      env.npm_config_registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const seeded = await runCommandWithTimeout(
        ["npm", "view", "openclaw@latest", "version", "--global"],
        { timeoutMs: 30_000, env },
      );
      expect(seeded.stdout.trim()).toBe("2026.6.6");
    }

    const runCommand = createNpmMetadataCommandRunner();
    expect(runCommand).toBeDefined();
    for (const npm of [{ runCommand }, { command: "npm" }]) {
      for (const target of ["latest", "^2026.6.0"]) {
        await expect(
          fetchNpmPackageTargetStatus({ target, timeoutMs: 30_000, env, ...npm }),
        ).resolves.toMatchObject({ version: null, error: expect.stringContaining("ECONNREFUSED") });
      }
      await expect(
        fetchNpmPackageTargetStatus({
          target: "2026.6.6",
          timeoutMs: 30_000,
          env: { ...env, npm_config_offline: "true" },
          ...npm,
        }),
      ).resolves.toMatchObject({ version: "2026.6.6" });
    }
  });
});

it("times out when the public registry response body stalls after headers", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
    const signal = init?.signal;
    if (!signal) {
      throw new Error("missing registry request signal");
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), {
            once: true,
          });
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  const resultPromise = Promise.race([
    fetchNpmPackageTargetStatus({ target: "latest", timeoutMs: 50 }),
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("registry response body exceeded timeoutMs")), 2000);
    }),
  ]);
  await vi.advanceTimersByTimeAsync(2000);

  expectPackageError(await resultPromise, "TimeoutError: request timed out");
});

it("cancels public registry HTTP failure bodies", async () => {
  const cancel = vi.spyOn(ReadableStream.prototype, "cancel");
  registryReply("latest", { status: 503, body: "unavailable" });

  expect(await packageTarget({ target: "latest" })).toEqual({
    version: null,
    nodeEngine: null,
    error: "HTTP 503",
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("returns error on oversized public registry response exceeding 16 MiB", async () => {
  const ONE_MIB = 1024 * 1024;
  registryReply("latest", {
    body: Buffer.alloc(16 * ONE_MIB + 1, 0x41),
    headers: { "content-type": "application/json" },
  });

  const result = await fetchNpmPackageTargetStatus({ target: "latest", timeoutMs: 5000 });
  expectPackageError(result, ["JSON response exceeds", "16777216"]);
});

it("resolves beta and stable within one registry response delay", async () => {
  vi.useFakeTimers();
  try {
    const runCommand = vi.fn<NpmMetadataCommandRunner>(async (argv) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });
      return commandResult({
        version: argv[2] === "openclaw@beta" ? "2026.9.1-beta.1" : "2026.8.30",
      });
    });
    const completed = vi.fn();
    const pending = resolveNpmChannelTag({ channel: "beta", timeoutMs: 1000, runCommand });
    void pending.then(completed);

    await vi.advanceTimersByTimeAsync(200);

    expect(completed).toHaveBeenCalledWith(
      expect.objectContaining({ tag: "beta", version: "2026.9.1-beta.1" }),
    );
    await pending;
  } finally {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  }
});

it.each([
  [
    "malformed JSON",
    { stdout: "not valid json {", stderr: "", code: 0 },
    ["npm view returned invalid JSON", "SyntaxError"],
  ],
  [
    "missing package",
    { stdout: "", stderr: "npm ERR! 404 Not Found", code: 1 },
    "npm view failed: npm ERR! 404 Not Found",
  ],
  [
    "a registry address with credentials",
    {
      stdout: "",
      stderr: "npm error 401 Unauthorized - GET https://mirror-user:***@mirror.test/openclaw",
      code: 1,
    },
    "npm view failed: npm error 401 Unauthorized - GET https://mirror.test/openclaw",
  ],
] as const)("reports npm view errors for %s", async (_name, reply, error) => {
  expectPackageError(
    await packageTarget({ target: "openclaw", runCommand: async () => reply }),
    typeof error === "string" ? error : [...error],
  );
});
it("does not query the selector after the channel request was aborted", async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    resolveNpmChannelTag({ channel: "extended-stable", signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(mockHttp.requests()).toHaveLength(0);
});

it("does not query the exact package after cancellation during selector lookup", async () => {
  const controller = new AbortController();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    controller.abort();
    return Response.json({ version: "2026.6.33" });
  });

  await expect(
    registryStatus({
      resolveRegistryChannel: () => "extended-stable",
      signal: controller.signal,
      timeoutMs: undefined,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it.each([
  ["http://127.0.0.1:4873/", "@kevins8/openclaw", "2000.4.34"],
  ["https://registry.example.com/", "openclaw", "2026.6.33"],
])("allows package overrides only for loopback registries: %s", async (registry, name, version) => {
  const base = name === "openclaw" ? "https://registry.npmjs.org/" : registry;
  for (const target of ["extended-stable", version]) {
    mockHttp.intercept({
      url: `${base}${encodeURIComponent(name)}/${target}`,
      reply: { json: { version } },
    });
  }
  await expect(
    extendedStable({
      packageName: "@kevins8/openclaw",
      env: { OPENCLAW_UPDATE_PACKAGE_SPEC: "@kevins8/openclaw", NPM_CONFIG_REGISTRY: registry },
    }),
  ).resolves.toEqual({
    status: "resolved",
    selector: "extended-stable",
    version,
    nodeEngine: null,
    ...(name === "openclaw" ? { schemaVersions: legacySchemaVersions } : {}),
    packageSpec: `${name}@${version}`,
  });
});

it("keeps the Node requirement and database limits of the exact extended-stable release", async () => {
  registryReply("extended-stable", { json: { version: "2026.6.33" } });
  const schemaVersions = { state: 40, agent: 42 };
  registryReply("2026.6.33", {
    json: { ...packageMetadata("2026.6.33", ">=999"), openclaw: { schemaVersions } },
  });
  await expect(
    resolveNpmChannelTag({ channel: "extended-stable", timeoutMs: 1000 }),
  ).resolves.toMatchObject({
    version: "2026.6.33",
    metadata: { nodeEngine: ">=999", schemaVersions },
  });
});

it.each([
  { reason: "selector_missing", reply: { status: 404, body: "not found" } },
  {
    reason: "selector_query_failed",
    reply: { body: "{", headers: { "content-type": "application/json" } },
  },
])("returns $reason for an unusable public selector", async ({ reason, reply }) => {
  registryReply("extended-stable", reply);
  await expect(extendedStable()).resolves.toEqual({ status: "failed", reason });
});

it("returns exact_package_mismatch when exact readback differs", async () => {
  registryReply("extended-stable", { json: { version: "2026.6.33" } });
  registryReply("2026.6.33", { json: { version: "2026.6.34" } });

  await expect(extendedStable()).resolves.toEqual({
    status: "failed",
    reason: "exact_package_mismatch",
  });
  expect(mockHttp.requests().map((request) => request.fullUrl)).not.toContain(
    "https://registry.npmjs.org/openclaw/latest",
  );
});

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ"])(
  "rejects archive-shaped extended-stable version %s before exact lookup",
  async (version) => {
    registryReply("extended-stable", { json: { version } });
    await expect(extendedStable()).resolves.toEqual({
      status: "failed",
      reason: "selector_query_failed",
    });
    expect(mockHttp.requests().map((request) => request.fullUrl)).toEqual([
      registryUrl("extended-stable"),
    ]);
  },
);

it("rejects Git installs before making a registry request", async () => {
  await expect(extendedStable({ installKind: "git" })).resolves.toEqual({
    status: "failed",
    reason: "unsupported_git_channel",
  });
  expect(mockHttp.requests()).toHaveLength(0);
});
it("formats branch, detached tag, and non-git installs", () => {
  const label = (git: Partial<NonNullable<Parameters<typeof formatGitInstallLabel>[0]["git"]>>) =>
    formatGitInstallLabel({
      root: "/repo",
      installKind: "git",
      packageManager: "pnpm",
      git: {
        root: "/repo",
        sha: "1234567890abcdef",
        tag: null,
        branch: "main",
        upstream: "origin/main",
        dirty: false,
        ahead: 0,
        behind: 0,
        fetchOk: true,
        ...git,
      },
    });
  expect(label({})).toBe("main · @ 12345678");
  expect(label({ sha: "abcdef1234567890", tag: "v1.2.3", branch: "HEAD" })).toBe(
    "detached · tag v1.2.3 · @ abcdef12",
  );

  expect(
    formatGitInstallLabel({
      root: null,
      installKind: "package",
      packageManager: "pnpm",
    }),
  ).toBeNull();
});

it.each(["beta", "latest"])(
  "uses the available beta-channel target when %s fails",
  async (failedTag) => {
    vi.spyOn(processExec, "runCommandWithTimeout").mockRejectedValue(new Error("spawn npm ENOENT"));
    const selectedTag = failedTag === "beta" ? "latest" : "beta";
    for (const tag of ["beta", "latest"]) {
      registryReply(
        tag,
        tag === failedTag
          ? { status: 503, body: "unavailable" }
          : { json: { version: "2026.6.6" } },
      );
    }

    const status = await registryStatus({ resolveRegistryChannel: () => "beta" });

    expect(status.registry).toEqual({ latestVersion: "2026.6.6", tag: selectedTag });
  },
);

it("reports unsupported_git_channel for Git status without querying npm", async () => {
  await withTestDir({ prefix: "openclaw-update-check-git-channel-" }, async (root) => {
    await writeJson(path.join(root, "package.json"), {
      name: "openclaw",
      packageManager: "pnpm@12.0.0",
    });
    const initialized = await runCommandWithTimeout(["git", "init"], {
      cwd: root,
      timeoutMs: 1000,
    });
    expect(initialized, initialized.stderr).toMatchObject({ code: 0, termination: "exit" });
    const status = await registryStatus({
      root,
      resolveRegistryChannel: () => "extended-stable",
      fetchGit: false,
    });

    expect(status.registry).toEqual({
      latestVersion: null,
      tag: "extended-stable",
      error: "unsupported_git_channel",
      reason: "unsupported_git_channel",
    });
    expect(mockHttp.requests()).toHaveLength(0);
  });
});
