import assert from "node:assert/strict";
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
import { UPDATE_NETWORK_TIMEOUT_MS } from "./update-network-budget.js";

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
const nodeRunnerFixtureUnsupported = process.platform !== "win32" || Boolean(process.versions.bun);
const STOCK_NPM_CMD = [
  ":: Created by npm, please don't edit manually.",
  "@ECHO OFF",
  "",
  "SETLOCAL",
  "",
  'SET "NODE_EXE=%~dp0\\node.exe"',
  'IF NOT EXIST "%NODE_EXE%" (',
  '  SET "NODE_EXE=node"',
  ")",
  "",
  'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
  'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
  `FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (`,
  '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
  ")",
  'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
  '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
  ")",
  "",
  '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
  "",
].join("\r\n");
const npmFixture = {
  command: process.platform === "win32" ? "C:/fixture/npm.cmd" : "/fixture/npm",
  node: process.execPath,
};
const legacySchemaVersions = { state: 1, agent: 1 };
const packageMetadata = (version: string, node = ">=22.19.0") => ({
  version,
  engines: { node },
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
      (
        await checkUpdateStatus({
          root: null,
          includeRegistry: true,
          signal: new AbortController().signal,
          npm: npmFixture,
        })
      ).registry?.latestVersion,
  },
])("allows slow registry metadata for $name", async ({ name, run }) => {
  vi.useFakeTimers();
  if (name === "update status") {
    const viewCalls: Array<{ argv: string[]; timeoutMs?: number; signal?: AbortSignal }> = [];
    let markViewEntered: () => void = () => {};
    const viewEntered = new Promise<void>((resolve) => {
      markViewEntered = resolve;
    });
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(
      async (argv, optionsOrTimeout) => {
        const options = typeof optionsOrTimeout === "object" ? optionsOrTimeout : undefined;
        if (argv[1]?.endsWith("npm-prefix.js")) {
          return { stdout: "", stderr: "", code: 1 } as never;
        }
        viewCalls.push({ argv, timeoutMs: options?.timeoutMs, signal: options?.signal });
        markViewEntered();
        return await new Promise((resolve, reject) => {
          const signal = options?.signal;
          if (!signal) {
            reject(new Error("Registry command has no cancellation signal"));
            return;
          }
          const timeout = setTimeout(
            () => resolve({ stdout: "", stderr: "timed out", code: null } as never),
            options?.timeoutMs ?? 0,
          );
          const success = setTimeout(() => {
            clearTimeout(timeout);
            resolve({
              stdout: JSON.stringify({ version: "2026.8.33" }),
              stderr: "",
              code: 0,
            } as never);
          }, 299_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timeout);
              clearTimeout(success);
              reject(new Error("Registry command aborted"));
            },
            { once: true },
          );
        });
      },
    );
    const result = run();
    await viewEntered;
    await vi.advanceTimersByTimeAsync(598_000);
    await expect(result).resolves.toBe("2026.8.33");
    expect(viewCalls).toHaveLength(1);
    expect(viewCalls[0]?.argv).toContain("view");
    expect(viewCalls[0]?.timeoutMs).toBe(UPDATE_NETWORK_TIMEOUT_MS);
    expect(viewCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    return;
  }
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
      });
    }),
  );
  const result = run();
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

it("uses npm global scope, user config auth, and ignores project npmrc for real metadata", async () => {
  await withTestDir({ prefix: "openclaw-update-check-npm-view-" }, async (base) => {
    const requests: Array<{ url: string; authorization?: string }> = [];
    await using server = http.createServer((req, res) => {
      requests.push({
        url: req.url ?? "",
        authorization: req.headers.authorization,
      });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          name: "openclaw",
          "dist-tags": { latest: "2026.6.6" },
          versions: {
            "2026.6.6": {
              name: "openclaw",
              ...packageMetadata("2026.6.6"),
            },
          },
        }),
      );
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

it("reports npm subprocess timeouts as safe timeout errors", async () => {
  expectPackageError(
    await packageTarget({
      target: "openclaw",
      runCommand: async () => ({
        stdout: "",
        stderr: "",
        code: null,
        killed: true,
        termination: "timeout",
      }),
    }),
    "TimeoutError: request timed out",
  );
});

it("reads registry status through npm so the configured registry applies", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const viewCalls: string[][] = [];
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
    if (argv[1]?.endsWith("npm-prefix.js")) {
      return { stdout: "", stderr: "", code: 1 } as never;
    }
    viewCalls.push(argv);
    return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
  });

  const status = await registryStatus({ npm: npmFixture });

  expect(status.registry).toEqual({ latestVersion: "2026.12.21" });
  expect(viewCalls).toHaveLength(1);
  expect(viewCalls[0]).toContain("openclaw@latest");
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("forwards the caller signal to the npm metadata command", async () => {
  const controller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(
    async (argv, optionsOrTimeout) => {
      if (argv[1]?.endsWith("npm-prefix.js")) {
        return { stdout: "", stderr: "", code: 1 } as never;
      }
      signals.push(typeof optionsOrTimeout === "object" ? optionsOrTimeout.signal : undefined);
      return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
    },
  );

  await registryStatus({ signal: controller.signal, npm: npmFixture });

  expect(signals).toEqual([controller.signal]);
});

it.skipIf(Boolean(process.versions.bun))(
  "uses the npm executable beside Node when PATH omits its directory",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-node-npm-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, process.platform === "win32" ? "node.exe" : "node");
      const npmName = process.platform === "win32" ? "npm.cmd" : "npm";
      await fs.mkdir(nodeDir);
      await fs.writeFile(node, "");
      await fs.writeFile(path.join(nodeDir, npmName), "", { mode: 0o755 });
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: path.join(root, "empty"), PATHEXT: ".CMD" },
      });

      expect(runner).toBeTypeOf("function");
      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls[0]?.[0]).toBe(path.join(nodeDir, npmName));
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "finds npm in a quoted Windows PATH entry for discovery",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-quoted-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const npmDir = path.join(root, "npm");
      const npmCmd = path.join(npmDir, "npm.cmd");
      await fs.mkdir(nodeDir);
      await fs.mkdir(npmDir);
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: `"${npmDir}"`, PATHEXT: ".CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls[0]?.[0]).toBe(npmCmd);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "uses the npm CLI selected by the Windows npm.cmd prefix launcher",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-prefix-" }, async (root) => {
      const nodeDir = path.join(root, "R&D", "nodejs");
      const node = path.join(nodeDir, "node.exe");
      const npmDir = path.join(root, "npm launcher");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const prefixScript = path.join(npmDir, "node_modules", "npm", "bin", "npm-prefix.js");
      const adjacentCli = path.join(npmDir, "node_modules", "npm", "bin", "npm-cli.js");
      const prefix = path.join(root, "global prefix");
      const prefixCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(path.dirname(adjacentCli), { recursive: true });
      await fs.mkdir(path.dirname(prefixCli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(
        prefixScript,
        `process.stdout.write(${JSON.stringify(prefix)} + "\\n");\n`,
      );
      await fs.writeFile(adjacentCli, "");
      await fs.writeFile(prefixCli, "");
      const probeCalls: string[][] = [];
      const viewCalls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        if (argv[1] === prefixScript) {
          probeCalls.push(argv);
          return { stdout: `${prefix}\n`, stderr: "", code: 0 } as never;
        }
        viewCalls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const env = { PATH: `"${npmDir}"`, PATHEXT: ".CMD" };
      const runner = createNpmMetadataCommandRunner({ node, env });
      const selectedRunner = createNpmMetadataCommandRunner({
        npm: { command: npmCmd, node },
        env,
      });
      assert(runner);
      assert(selectedRunner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      await selectedRunner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });

      expect(probeCalls).toEqual([
        [node, prefixScript],
        [node, prefixScript],
      ]);
      expect(viewCalls.map((argv) => argv.slice(0, 2))).toEqual([
        [node, prefixCli],
        [node, prefixCli],
      ]);
      expect(viewCalls[0]?.slice(2)).toEqual(["view", "openclaw@latest"]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "uses the Node executable beside a selected Windows npm.cmd",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-launcher-node-" }, async (root) => {
      const gatewayNodeDir = path.join(root, "gateway-node");
      const gatewayNode = path.join(gatewayNodeDir, "node.exe");
      const npmDir = path.join(root, "stock npm");
      const launcherNode = path.join(npmDir, "node.exe");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const prefixScript = path.join(npmDir, "node_modules", "npm", "bin", "npm-prefix.js");
      const prefix = path.join(root, "global prefix");
      const prefixCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(gatewayNodeDir, { recursive: true });
      await fs.mkdir(path.dirname(prefixScript), { recursive: true });
      await fs.mkdir(path.dirname(prefixCli), { recursive: true });
      await fs.writeFile(gatewayNode, "");
      await fs.writeFile(launcherNode, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(prefixScript, "");
      await fs.writeFile(prefixCli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        if (argv[1] === prefixScript) {
          return {
            stdout: `${prefix}
`,
            stderr: "",
            code: 0,
          } as never;
        }
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node: gatewayNode,
        env: { PATH: npmDir, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([
        [launcherNode, prefixScript],
        [launcherNode, prefixCli, "view", "openclaw@latest"],
      ]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "reports a timeout without substituting another npm when the prefix probe exhausts the caller budget",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-probe-timeout-" }, async (root) => {
      const npmDir = path.join(root, "stock npm");
      const launcherNode = path.join(npmDir, "node.exe");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const adjacentCli = path.join(npmDir, "node_modules", "npm", "bin", "npm-cli.js");
      const prefixScript = path.join(npmDir, "node_modules", "npm", "bin", "npm-prefix.js");
      await fs.mkdir(path.dirname(prefixScript), { recursive: true });
      await fs.writeFile(launcherNode, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(prefixScript, "");
      await fs.writeFile(adjacentCli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        if (argv[1] === prefixScript) {
          return {
            stdout: "",
            stderr: "",
            code: null,
            killed: true,
            termination: "timeout",
          } as never;
        }
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node: launcherNode,
        env: { PATH: path.join(root, "empty"), PATHEXT: ".CMD" },
      });

      assert(runner);
      const result = await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([[launcherNode, prefixScript]]);
      expect(result).toMatchObject({ code: null, killed: true, termination: "timeout" });
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "keeps a prefix-selected Windows npm that needs more than five seconds within the caller budget",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-slow-prefix-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const npmDir = path.join(root, "stock npm");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const prefixScript = path.join(npmDir, "node_modules", "npm", "bin", "npm-prefix.js");
      const prefix = path.join(root, "global prefix");
      const prefixCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(path.dirname(prefixScript), { recursive: true });
      await fs.mkdir(path.dirname(prefixCli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(prefixScript, "");
      await fs.writeFile(prefixCli, "");
      const probeOptions: Array<Record<string, unknown>> = [];
      const viewCalls: Array<{ argv: string[]; timeoutMs?: number }> = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        if (argv[1] === prefixScript) {
          probeOptions.push(typeof options === "object" && options ? { ...options } : {});
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 6_000);
          });
          return { stdout: `${prefix}\n`, stderr: "", code: 0 } as never;
        }
        viewCalls.push({
          argv,
          timeoutMs: typeof options === "object" && options ? options.timeoutMs : undefined,
        });
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: npmDir, PATHEXT: ".CMD" },
      });

      assert(runner);
      vi.useFakeTimers();
      try {
        const first = runner(["npm", "view", "openclaw@latest"], { timeoutMs: 30_000 });
        await vi.advanceTimersByTimeAsync(6_000);
        await first;
      } finally {
        vi.useRealTimers();
      }

      expect(probeOptions[0]?.timeoutMs).toBe(30_000);
      expect(viewCalls.map((call) => call.argv.slice(0, 2))).toEqual([[node, prefixCli]]);
      expect(viewCalls.map((call) => call.timeoutMs)).toEqual([24_000]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "keeps a generated Windows npm.cmd shim on its own selected CLI",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-shim-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const shimDir = path.join(root, "prefix A");
      const npmCmd = path.join(shimDir, "npm.cmd");
      const shimCli = path.join(shimDir, "node_modules", "npm", "bin", "npm-cli.js");
      const prefixScript = path.join(shimDir, "node_modules", "npm", "bin", "npm-prefix.js");
      const prefix = path.join(root, "prefix B");
      const prefixCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      const generatedShim =
        '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(path.dirname(shimCli), { recursive: true });
      await fs.mkdir(path.dirname(prefixCli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, generatedShim);
      await fs.writeFile(shimCli, "");
      await fs.writeFile(
        prefixScript,
        `process.stdout.write(${JSON.stringify(prefix)} + "\\n");\n`,
      );
      await fs.writeFile(prefixCli, "");
      const probeCalls: string[][] = [];
      const viewCalls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        if (argv[1] === prefixScript) {
          probeCalls.push(argv);
          return { stdout: `${prefix}\n`, stderr: "", code: 0 } as never;
        }
        viewCalls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: shimDir, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(probeCalls).toEqual([]);
      expect(viewCalls).toEqual([[node, shimCli, "view", "openclaw@latest"]]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "launches a generated Windows npm.cmd shim from a path with an ampersand through its own Node",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-shim-ampersand-" }, async (root) => {
      const gatewayNodeDir = path.join(root, "gateway-node");
      const gatewayNode = path.join(gatewayNodeDir, "node.exe");
      const shimDir = path.join(root, "R&D", "shim");
      const shimNode = path.join(shimDir, "node.exe");
      const npmCmd = path.join(shimDir, "npm.cmd");
      const shimCli = path.join(shimDir, "node_modules", "npm", "bin", "npm-cli.js");
      const generatedShim =
        '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';
      await fs.mkdir(gatewayNodeDir, { recursive: true });
      await fs.mkdir(path.dirname(shimCli), { recursive: true });
      await fs.writeFile(gatewayNode, "");
      await fs.writeFile(shimNode, "");
      await fs.writeFile(npmCmd, generatedShim);
      await fs.writeFile(shimCli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node: gatewayNode,
        env: { PATH: `"${shimDir}"`, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([[shimNode, shimCli, "view", "openclaw@latest"]]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "runs a generated Windows npm.cmd launcher that sets its own registry as the selected launcher",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-launcher-env-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const launcherDir = path.join(root, "mirror launcher");
      const npmCmd = path.join(launcherDir, "npm.cmd");
      const cli = path.join(launcherDir, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(path.dirname(cli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(
        npmCmd,
        '@ECHO off\r\nSET "npm_config_registry=http://127.0.0.1:4873/"\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
      );
      await fs.writeFile(cli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: launcherDir, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([[npmCmd, "view", "openclaw@latest"]]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "runs a customized stock Windows npm.cmd launcher instead of bypassing its settings",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-stock-custom-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const npmDir = path.join(root, "stock npm");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const cliDir = path.join(npmDir, "node_modules", "npm", "bin");
      const prefixScript = path.join(cliDir, "npm-prefix.js");
      const prefixCli = path.join(cliDir, "npm-cli.js");
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(cliDir, { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(
        npmCmd,
        STOCK_NPM_CMD.replace(
          "SETLOCAL\r\n",
          'SETLOCAL\r\nSET "npm_config_registry=http://127.0.0.1:4873/"\r\n',
        ),
      );
      await fs.writeFile(prefixScript, "");
      await fs.writeFile(prefixCli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: npmDir, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([[npmCmd, "view", "openclaw@latest"]]);
    });
  },
);

it("keeps the configured npm cache and log directory for managed target lookup", async () => {
  await withTestDir({ prefix: "openclaw-update-check-npm-managed-cache-" }, async (root) => {
    const npmDir = path.join(root, "npm");
    const npmCommand = path.join(npmDir, process.platform === "win32" ? "npm.cmd" : "npm");
    await fs.mkdir(npmDir, { recursive: true });
    await fs.writeFile(npmCommand, "");
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (_argv, options) => {
      capturedEnv = typeof options === "object" && options ? options.env : undefined;
      return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
    });
    const configuredCache = path.join(root, "configured-cache");
    const configuredLogs = path.join(root, "configured-logs");
    const env = {
      npm_config_cache: configuredCache,
      npm_config_logs_dir: configuredLogs,
      npm_config_offline: "true",
    };

    const runner = createNpmMetadataCommandRunner({
      npm: { command: npmCommand, node: process.execPath },
      env,
    });

    assert(runner);
    await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000, env });
    expect(capturedEnv).toBe(env);
  });
});

it("runs npm metadata with a disposable cache and log workspace", async () => {
  await withTestDir({ prefix: "openclaw-update-check-npm-cache-" }, async (root) => {
    const home = path.join(root, "home");
    const npmDir = path.join(root, "npm");
    const npmCommand = path.join(npmDir, process.platform === "win32" ? "npm.cmd" : "npm");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(npmDir, { recursive: true });
    await fs.writeFile(npmCommand, "");
    const cacheDirs: string[] = [];
    const logsDirs: string[] = [];
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (_argv, options) => {
      const env = typeof options === "object" && options ? options.env : undefined;
      expect(env?.npm_config_update_notifier).toBe("false");
      const cache = env?.npm_config_cache;
      expect(typeof cache).toBe("string");
      const cacheDir = String(cache);
      expect(cacheDir.startsWith(home)).toBe(false);
      expect(
        await fs.stat(cacheDir).then(
          () => true,
          () => false,
        ),
      ).toBe(true);
      const logs = env?.npm_config_logs_dir;
      expect(typeof logs).toBe("string");
      const logsDir = String(logs);
      expect(logsDir).not.toBe(cacheDir);
      expect(logsDir.startsWith(home)).toBe(false);
      const logsStat = await fs.stat(logsDir).catch(() => undefined);
      expect(logsStat?.isDirectory()).toBe(true);
      await fs.writeFile(path.join(cacheDir, "npm-debug.log"), "{}");
      await fs.writeFile(path.join(logsDir, "debug.log"), "{}");
      cacheDirs.push(cacheDir);
      logsDirs.push(logsDir);
      return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
    });

    const runner = createNpmMetadataCommandRunner({
      npm: { command: npmCommand, node: process.execPath },
      env: { PATH: "", HOME: home, PATHEXT: ".EXE;.CMD" },
      isolateArtifacts: true,
    });

    assert(runner);
    const result = await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
    expect(result.code).toBe(0);
    expect(cacheDirs).toHaveLength(1);
    expect(logsDirs).toHaveLength(1);
    expect(await fs.readdir(home)).toEqual([]);
    expect(
      await fs.stat(cacheDirs[0]!).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(
      await fs.stat(logsDirs[0]!).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});

it.skipIf(nodeRunnerFixtureUnsupported)(
  "keeps the selected PATH npm executable when Node also bundles an npm CLI",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-exe-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const bundledCli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
      const npmDir = path.join(root, "selected npm");
      const npmExe = path.join(npmDir, "npm.exe");
      await fs.mkdir(path.dirname(bundledCli), { recursive: true });
      await fs.mkdir(npmDir);
      await fs.writeFile(node, "");
      await fs.writeFile(bundledCli, "");
      await fs.writeFile(npmExe, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: npmDir, PATHEXT: ".EXE;.CMD" },
      });

      assert(runner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      expect(calls).toEqual([[npmExe, "view", "openclaw@latest"]]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "probes the Windows npm launcher once through the caller's command budget",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-prefix-budget-" }, async (root) => {
      const nodeDir = path.join(root, "node");
      const node = path.join(nodeDir, "node.exe");
      const npmDir = path.join(root, "npm launcher");
      const npmCmd = path.join(npmDir, "npm.cmd");
      const prefixScript = path.join(npmDir, "node_modules", "npm", "bin", "npm-prefix.js");
      const prefix = path.join(root, "global prefix");
      const prefixCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.mkdir(path.dirname(prefixScript), { recursive: true });
      await fs.mkdir(path.dirname(prefixCli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(prefixScript, "");
      await fs.writeFile(prefixCli, "");
      const probeOptions: Array<Record<string, unknown>> = [];
      const viewCalls: Array<{ argv: string[]; timeoutMs?: number }> = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        if (argv[1] === prefixScript) {
          probeOptions.push(typeof options === "object" && options ? { ...options } : {});
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 250);
          });
          return { stdout: `${prefix}\n`, stderr: "", code: 0 } as never;
        }
        viewCalls.push({
          argv,
          timeoutMs: typeof options === "object" && options ? options.timeoutMs : undefined,
        });
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });
      const controller = new AbortController();
      const runner = createNpmMetadataCommandRunner({
        node,
        env: { PATH: `"${npmDir}"`, PATHEXT: ".CMD" },
      });

      assert(runner);
      vi.useFakeTimers();
      try {
        const first = runner(["npm", "view", "openclaw@latest"], {
          timeoutMs: 1000,
          signal: controller.signal,
        });
        await vi.advanceTimersByTimeAsync(250);
        await first;
        await runner(["npm", "view", "openclaw@beta"], {
          timeoutMs: 1000,
          signal: controller.signal,
        });
      } finally {
        vi.useRealTimers();
      }

      expect(probeOptions).toHaveLength(1);
      expect(probeOptions[0]?.signal).toBe(controller.signal);
      expect(probeOptions[0]?.timeoutMs).toBe(1000);
      expect(viewCalls.map((call) => call.argv.slice(0, 2))).toEqual([
        [node, prefixCli],
        [node, prefixCli],
      ]);
      expect(viewCalls.map((call) => call.timeoutMs)).toEqual([750, 1000]);
    });
  },
);

it.skipIf(nodeRunnerFixtureUnsupported)(
  "launches npm through the selected Node when the install path has a shell metacharacter",
  async () => {
    await withTestDir({ prefix: "openclaw-update-check-npm-ampersand-" }, async (root) => {
      const nodeDir = path.join(root, "R&D", "nodejs");
      const node = path.join(nodeDir, "node.exe");
      const npmCmd = path.join(nodeDir, "npm.cmd");
      const cli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
      await fs.mkdir(path.dirname(cli), { recursive: true });
      await fs.writeFile(node, "");
      await fs.writeFile(npmCmd, STOCK_NPM_CMD);
      await fs.writeFile(cli, "");
      const calls: string[][] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
        calls.push(argv);
        return { stdout: JSON.stringify({ version: "2026.12.21" }), stderr: "", code: 0 } as never;
      });

      const env = { PATH: path.join(root, "empty"), PATHEXT: ".CMD" };
      const runner = createNpmMetadataCommandRunner({ node, env });
      const selectedRunner = createNpmMetadataCommandRunner({
        npm: { command: npmCmd, node },
        env,
      });
      assert(runner);
      assert(selectedRunner);
      await runner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });
      await selectedRunner(["npm", "view", "openclaw@latest"], { timeoutMs: 1000 });

      expect(calls.map((argv) => argv.slice(0, 2))).toEqual([
        [node, cli],
        [node, cli],
      ]);
      expect(calls[0]?.slice(2)).toEqual(["view", "openclaw@latest"]);
    });
  },
);

it("checks extended-stable through its public selector when bundled npm is unavailable", async () => {
  mockHttp.intercept({
    url: registryUrl("extended-stable"),
    reply: { json: { version: "2026.12.20" } },
  });
  mockHttp.intercept({
    url: registryUrl("2026.12.20"),
    reply: { json: packageMetadata("2026.12.20") },
  });
  const npmCommand = await import("./npm-command.js");
  vi.spyOn(npmCommand, "resolveNpmCommand").mockImplementation(() => {
    throw new Error("Bundled npm CLI is missing");
  });
  const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
  Object.defineProperty(process.versions, "bun", { value: "1.0.0", configurable: true });
  try {
    await expect(
      registryStatus({ resolveRegistryChannel: () => "extended-stable" }),
    ).resolves.toMatchObject({
      registry: { latestVersion: "2026.12.20", tag: "extended-stable" },
    });
    expect(npmCommand.resolveNpmCommand).not.toHaveBeenCalled();
  } finally {
    if (bun) {
      Object.defineProperty(process.versions, "bun", bun);
    } else {
      Reflect.deleteProperty(process.versions, "bun");
    }
  }
});

it("falls back to public registry metadata when bundled npm is unavailable", async () => {
  registryReply("latest", { json: packageMetadata("2026.12.25") });
  const npmCommand = await import("./npm-command.js");
  vi.spyOn(npmCommand, "resolveNpmCommand").mockImplementation(() => {
    throw new Error("Bundled npm CLI is missing: /opt/openclaw/node_modules/npm/bin/npm-cli.js");
  });
  const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
  Object.defineProperty(process.versions, "bun", { value: "1.0.0", configurable: true });
  try {
    await expect(registryStatus({ resolveRegistryChannel: () => "stable" })).resolves.toMatchObject(
      {
        registry: { latestVersion: "2026.12.25", tag: "latest" },
      },
    );
  } finally {
    if (bun) {
      Object.defineProperty(process.versions, "bun", bun);
    } else {
      Reflect.deleteProperty(process.versions, "bun");
    }
  }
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
    const selectedTag = failedTag === "beta" ? "latest" : "beta";
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) =>
      argv.includes(`openclaw@${failedTag}`)
        ? ({
            stdout: "",
            stderr: "npm error code E503\nnpm error 503 Service Unavailable",
            code: 1,
          } as never)
        : ({
            stdout: JSON.stringify({ version: "2026.6.6" }),
            stderr: "",
            code: 0,
          } as never),
    );

    const status = await registryStatus({ resolveRegistryChannel: () => "beta", npm: npmFixture });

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
