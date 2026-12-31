import { constants } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import {
  clearGatewayAgentCliShim,
  prepareGatewayAgentCliShim,
} from "../infra/openclaw-cli-shim.js";
import { runExec } from "../process/exec.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import type { SpawnInput } from "../process/supervisor/types.js";
import { withEnvAsync } from "../test-utils/env.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { resolvePreparedExecEnvironment } from "./bash-tools.exec-request-preparation.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { prepareGitHubToolEnvironment } from "./github-tool-identity.js";
import { refreshManagedGitHubProfileFiles } from "./github-tool-profile-files.js";

const boundary = vi.hoisted(() => ({ spawn: vi.fn(), prepare: vi.fn() }));
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn: boundary.spawn }),
}));
vi.mock("./shell-snapshot.js", () => ({
  maybeWrapCommandWithShellSnapshot: async (input: { command: string; env: unknown }) => {
    await boundary.prepare(input);
    return input.command;
  },
}));

let root: string;
let profileDir: string;
let hostsPath: string;
const safeMessage =
  "GitHub Identity credential is unavailable or insecure. Reconnect or change GitHub Identity, then retry.";

async function writeToken(token = "synthetic-launch-token", host = "github.com") {
  await fs.writeFile(hostsPath, `${host}:\n  oauth_token: ${token}\n`, { mode: 0o600 });
}

let supervisor: ReturnType<typeof createProcessSupervisor>;
let command: string;

function launch(overrides: Partial<Parameters<typeof runExecProcess>[0]>) {
  return runExecProcess({
    command,
    workdir: root,
    env: {
      HOME: root,
      ZDOTDIR: root,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GH_CONFIG_DIR: profileDir,
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    },
    githubProfileDir: profileDir,
    usePty: false,
    warnings: [],
    maxOutput: 1000,
    pendingMaxOutput: 1000,
    notifyOnExit: false,
    timeoutSec: 5,
    ...overrides,
  });
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "exec-private-credential-")));
  profileDir = path.join(root, "profile");
  hostsPath = path.join(profileDir, "hosts.yml");
  await fs.mkdir(profileDir, { mode: 0o700 });
  await writeToken();
  supervisor = createProcessSupervisor();
  boundary.spawn.mockReset().mockImplementation(supervisor.spawn.bind(supervisor));
  const fixture = path.join(root, "credential-outcome.cjs");
  await fs.writeFile(
    fixture,
    `
    const accounts = new Map([
      ["synthetic-launch-token", "selected"], ["synthetic-rotated-token", "rotated"],
      ["synthetic-fallback-token", "fallback"], ["synthetic-native-token", "native"],
    ]);
    process.stdout.write(accounts.get(process.env.GH_TOKEN) || "wrong-account");
  `,
  );
  command = [process.execPath, fixture].map(quoteCliArg).join(" ");
  boundary.prepare.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockReturnValue(0);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await supervisor.shutdown();
  resetProcessRegistryForTests();
  await fs.rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("local GitHub credential launch boundary", () => {
  it.each([
    { change: "rotate", after: "200\n200\n200\n401" },
    { change: "override", after: "200" },
    { change: "remove", after: "200" },
    { change: "wrapper", after: "200" },
  ])(
    "uses the managed GitHub credential in a running command after $change",
    async ({ change, after }) => {
      vi.useRealTimers();
      const launchToken = "synthetic-launch-token";
      const rotatedToken = "synthetic-rotated-token";
      const overrideToken = "synthetic-override-token";
      let acceptedToken = launchToken;
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, response) => {
            const expected = request.url === "/override" ? overrideToken : acceptedToken;
            response.writeHead(request.headers.authorization === `Bearer ${expected}` ? 200 : 401);
            response.end();
          }),
      });
      const gate = path.join(root, "rotate");
      let release: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        await withEnvAsync(
          { OPENCLAW_STATE_DIR: path.join(root, "state"), SHELL: "/bin/sh" },
          async () => {
            await prepareGatewayAgentCliShim();
            const bin = path.join(root, "tools");
            const wrapper = path.join(root, "wrapper");
            await Promise.all([
              fs.mkdir(bin),
              fs.mkdir(wrapper),
              runExec("/usr/bin/mkfifo", [gate]),
            ]);
            release = await fs.open(gate, constants.O_RDWR | constants.O_NONBLOCK);
            const probe = path.join(bin, "gh");
            await fs.writeFile(
              probe,
              `#!/bin/sh\nexec ${[process.execPath, path.join(root, "request.cjs")].map(quoteCliArg).join(" ")} "$@"\n`,
              { mode: 0o700 },
            );
            await fs.link(probe, path.join(bin, "git"));
            await fs.writeFile(
              path.join(root, "request.cjs"),
              `
          const [route = "", ...args] = process.argv.slice(2);
          if (route === "args") {
            console.log(JSON.stringify({ args, stdin: require("node:fs").readFileSync(0, "utf8"), path: process.env.PATH }));
            process.exitCode = 23;
          }
          require("node:http").get("http://127.0.0.1:${server.claim.port}/" + route, {
            headers: { authorization: "Bearer " + (process.env.GH_TOKEN || process.env.GH_ENTERPRISE_TOKEN) },
          }, (response) => { response.resume(); console.log(response.statusCode); });
        `,
            );
            await fs.writeFile(
              path.join(wrapper, "gh"),
              `#!/bin/sh
[ -z "\${TEST_WRAPPER_SEEN-}" ] || exit 99
export TEST_WRAPPER_SEEN=1
export PATH="\${PATH#*:}"
exec "$(command -v gh)" "$@"
`,
              { mode: 0o700 },
            );
            await fs.writeFile(path.join(root, ".profile"), 'PATH="$TEST_BIN:$PATH"\n');
            const expectedPath = `${bin}::/usr/bin:/bin:`;
            const afterRotation = {
              rotate: `gh; git; bash -lc gh; "$TEST_BIN/gh"`,
              override: 'GH_TOKEN="$TEST_OVERRIDE" gh override',
              remove: "gh",
              wrapper: `first=$(command -v gh); first=\${first%/*}
export PATH="$first:$TEST_WRAPPER:$first:${expectedPath}:$first"
printf 'stream input\\n' | gh args 'two words' 'two\nlines'`,
            }[change];
            const ready = Promise.withResolvers<void>();
            let stdout = "";
            let stderr = "";
            boundary.spawn.mockImplementationOnce((input: SpawnInput) =>
              supervisor.spawn({
                ...input,
                onStdout: (data) => {
                  stdout += data;
                  input.onStdout?.(data);
                },
                onStderr: (data) => {
                  stderr += data;
                  input.onStderr?.(data);
                },
              }),
            );
            const run = await launch({
              command: `gh; git; printf 'ready\\n'; read -r go < "$TEST_GATE"; ${afterRotation}`,
              pathPrepend: [bin],
              env: {
                HOME: root,
                PATH: "/usr/bin:/bin",
                GH_CONFIG_DIR: profileDir,
                TEST_GATE: gate,
                TEST_BIN: bin,
                TEST_WRAPPER: wrapper,
                TEST_OVERRIDE: overrideToken,
              },
              onUpdate: ({ details }) => {
                if (details?.status === "running" && details.tail?.includes("ready")) {
                  ready.resolve();
                }
              },
            });
            await Promise.race([
              ready.promise,
              run.promise.then(() => {
                throw new Error("Command exited before rotation");
              }),
            ]);
            if (change === "remove") {
              await fs.rm(profileDir, { recursive: true });
            } else {
              await refreshManagedGitHubProfileFiles(
                profileDir,
                { login: "synthetic-user", token: rotatedToken },
                { assertCurrent: () => {} },
              );
              acceptedToken = rotatedToken;
            }
            await release.write("go\n");
            const outcome = await run.promise;
            expect(outcome.exitCode).toBe(change === "wrapper" ? 23 : 0);
            const expectedArgs = JSON.stringify({
              args: ["two words", "two\nlines"],
              stdin: "stream input\n",
              path: expectedPath,
            });
            expect(stdout.trimEnd()).toBe(
              `200\n200\nready\n${change === "wrapper" ? `${expectedArgs}\n` : ""}${after}`,
            );
            if (change === "remove") {
              expect(stderr.trim().split("\n")).toEqual([
                expect.stringMatching(
                  /reconnect GitHub Identity in Settings, then start this command again/i,
                ),
              ]);
            } else {
              expect(stderr).toBe("");
            }
            const argv = JSON.stringify(boundary.spawn.mock.calls.map(([input]) => input.argv));
            for (const token of [launchToken, rotatedToken, overrideToken]) {
              expect(argv).not.toContain(token);
              expect(stderr).not.toContain(token);
            }
          },
        );
      } finally {
        clearGatewayAgentCliShim();
        await release?.close();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );

  it.each(["github.com", "ghe.example.test", "tenant.ghe.com"])(
    "uses only the selected %s profile at the actual child boundary",
    async (host) => {
      await writeToken("synthetic-launch-token", host);
      const probe = path.join(root, "host-credential-outcome.cjs");
      await fs.writeFile(
        probe,
        `process.stdout.write(JSON.stringify({
          host: process.env.GH_HOST,
          selected: process.env[${JSON.stringify(host === "ghe.example.test" ? "GH_ENTERPRISE_TOKEN" : "GH_TOKEN")}] === "synthetic-launch-token",
          cleared: !process.env.GITHUB_TOKEN && !process.env.GITHUB_ENTERPRISE_TOKEN && !process.env[${JSON.stringify(host === "ghe.example.test" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN")}],
        }));`,
      );
      const options = {
        command: [process.execPath, probe].map(quoteCliArg).join(" "),
        env: {
          HOME: root,
          ZDOTDIR: root,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GH_CONFIG_DIR: profileDir,
          GH_HOST: host,
          GH_TOKEN: "",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_TOKEN: "synthetic-ambient-fallback",
          GITHUB_ENTERPRISE_TOKEN: "synthetic-ambient-enterprise",
        },
      };
      const outcome = await (await launch(options)).promise;
      expect(outcome.exitCode).toBe(0);
      expect(JSON.parse(outcome.aggregated)).toEqual({ host, selected: true, cleared: true });
      if (host !== "github.com") {
        await writeToken();
        const refused = await (await launch(options)).promise;
        expect(refused.exitCode).toBe(1);
        expect(refused.aggregated).toContain(safeMessage);
      }
      expect(JSON.stringify(boundary.spawn.mock.calls)).not.toContain("synthetic-launch-token");
    },
  );

  it("keeps prepared, requested and PTY snapshot environments secretless", async () => {
    const prepared = prepareGitHubToolEnvironment({
      config: { tools: { github: { profileId: "ghp_11111111111111111111111111111111" } } },
      agentId: "main",
      env: { OPENCLAW_STATE_DIR: root },
    });
    profileDir = expectDefined(prepared.localIdentityEnv.GH_CONFIG_DIR, "managed GitHub profile");
    hostsPath = path.join(profileDir, "hosts.yml");
    await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
    await writeToken();
    const resolved = resolvePreparedExecEnvironment({
      execParams: { command: "echo synthetic" },
      host: "gateway",
      defaultPathPrepend: [],
      ...prepared,
      warnings: [],
    });
    const original = JSON.stringify({ prepared, resolved });
    Object.freeze(resolved.env);
    Object.freeze(resolved.requestedEnv);
    boundary.prepare.mockImplementation(async ({ env }) => {
      expect(env.GH_TOKEN).toBe("");
      await writeToken("synthetic-rotated-token");
    });
    const beforeSpawn = vi.fn(async () => {
      expect(JSON.stringify({ prepared, resolved })).toBe(original);
      await writeToken("synthetic-rotated-token");
      return undefined;
    });
    boundary.spawn.mockImplementationOnce((input: SpawnInput) => {
      expect(input.env?.GH_TOKEN).toBe("");
      expect(input.env?.GITHUB_TOKEN).toBe("");
      expect(input.env?.PATH).toBe(resolved.env.PATH);
      return supervisor.spawn(input);
    });
    const run = await launch({ env: resolved.env, usePty: true, beforeSpawn });
    expect((await run.promise).aggregated).toBe("rotated");
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(JSON.stringify({ prepared, resolved })).toBe(original);
    expect(JSON.stringify({ run, calls: boundary.spawn.mock.calls })).not.toContain(
      "synthetic-rotated-token",
    );
  });

  it.each(["rotate", "remove"])("rereads credentials on PTY fallback after %s", async (change) => {
    boundary.spawn
      .mockImplementationOnce(async (input: SpawnInput) => {
        expect(input.env?.GH_TOKEN).toBe("");
        if (change === "rotate") {
          await writeToken("synthetic-fallback-token");
        } else {
          await fs.rm(hostsPath);
        }
        throw new Error("synthetic PTY unavailable");
      })
      .mockImplementationOnce((input: SpawnInput) => {
        expect(input.mode).toBe("child");
        expect(input.env?.GH_TOKEN).toBe("");
        return supervisor.spawn(input);
      });
    const beforeSpawn = vi.fn(async () => undefined);
    const outcome = await (await launch({ usePty: true, beforeSpawn })).promise;
    expect(outcome.exitCode).toBe(change === "remove" ? 1 : 0);
    expect(outcome.aggregated).toContain(change === "remove" ? safeMessage : "fallback");
    expect(boundary.spawn).toHaveBeenCalledTimes(2);
    expect(beforeSpawn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(boundary.spawn.mock.calls)).not.toContain("synthetic-launch-token");
    expect(JSON.stringify(boundary.spawn.mock.calls)).not.toContain("synthetic-fallback-token");
  });

  it.each(["deny", "abort"])("does not launch or retry a PTY preflight %s", async (failure) => {
    const controller = new AbortController();
    const beforeSpawn = vi.fn(async () => {
      await fs.rm(hostsPath);
      if (failure === "abort") {
        controller.abort(new Error("synthetic cancellation"));
      } else {
        throw new Error("synthetic refusal");
      }
      return undefined;
    });
    const warnings: string[] = [];
    await expect(
      launch({ usePty: true, beforeSpawn, startupSignal: controller.signal, warnings }),
    ).rejects.toThrow(failure === "abort" ? "synthetic cancellation" : "synthetic refusal");
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("hands the token to a command without a launcher process or an open descriptor", async () => {
    const beforeSpawn = vi.fn(async () => {
      await writeToken("synthetic-rotated-token");
      return undefined;
    });
    const probe = path.join(root, "descriptors.cjs");
    await fs.writeFile(
      probe,
      `const fs = require("node:fs");
      const seen = fs.readFileSync(0, "utf8");
      let extra = "closed";
      try { extra = fs.fstatSync(3).isFIFO() ? "pipe" : "other"; } catch {}
      process.stdout.write(JSON.stringify({ rotated: process.env.GH_TOKEN === "synthetic-rotated-token", stdin: seen, inheritsTokenPipe: extra === "pipe" }));`,
    );
    const outcome = await (
      await launch({
        command: [process.execPath, probe].map(quoteCliArg).join(" "),
        beforeSpawn,
      })
    ).promise;
    expect(JSON.parse(outcome.aggregated)).toEqual({
      rotated: true,
      stdin: "",
      inheritsTokenPipe: false,
    });
    const [input] = expectDefined(boundary.spawn.mock.calls[0], "spawn call");
    expect(JSON.stringify(input.argv)).not.toContain("github-exec-launcher");
    expect(JSON.stringify(input)).not.toContain("synthetic-rotated-token");
  });

  it.each([
    "tokenless",
    "malformed",
    "multiline",
    "alias",
    "oversize",
    "symlink-file",
    "symlink-directory",
    "hardlink",
    "public-file",
    "public-directory",
    "directory-file",
  ])("refuses a %s profile without secret-bearing diagnostics or PTY retry", async (fault) => {
    const yaml: Record<string, string> = {
      tokenless: "github.com: {}",
      malformed: "github.com: [synthetic-secret: ",
      multiline: 'github.com: { oauth_token: "synthetic\\nsecret" }',
      alias: "token: &token synthetic-secret\ngithub.com: { oauth_token: *token }",
      oversize: "#" + "synthetic-secret".repeat(5000),
    };
    if (yaml[fault]) {
      await fs.writeFile(hostsPath, yaml[fault]);
    } else if (fault === "public-file") {
      await fs.chmod(hostsPath, 0o644);
    } else if (fault === "public-directory") {
      await fs.chmod(profileDir, 0o755);
    } else if (fault === "hardlink") {
      await fs.link(hostsPath, path.join(root, "hardlink"));
    } else if (fault === "directory-file") {
      await fs.rm(hostsPath);
      await fs.mkdir(hostsPath);
    } else {
      const target = fault === "symlink-file" ? hostsPath : profileDir;
      await fs.rename(target, `${target}-real`);
      await fs.symlink(`${target}-real`, target);
    }
    for (const usePty of [true, false]) {
      boundary.spawn.mockClear();
      const beforeSpawn = vi.fn(async () => undefined);
      const warnings: string[] = [];
      const outcome = await (await launch({ usePty, beforeSpawn, warnings })).promise;
      expect(outcome.exitCode).toBe(1);
      expect(outcome.aggregated.replace(/\r\n/g, "\n")).toBe(
        `${safeMessage}\nGitHub Identity stage: credential-read\n\n(Command exited with code 1)`,
      );
      expect(warnings).toEqual([]);
      expect(beforeSpawn).toHaveBeenCalledOnce();
      expect(boundary.spawn).toHaveBeenCalledOnce();
    }
  });

  it("does not infer a managed binding from arbitrary GH_CONFIG_DIR", async () => {
    const env = {
      GH_CONFIG_DIR: path.join(root, "unavailable"),
      GH_TOKEN: "synthetic-native-token",
    };
    boundary.spawn.mockImplementationOnce((input: SpawnInput) => {
      expect(input.env).toMatchObject(env);
      return supervisor.spawn(input);
    });
    const outcome = await (await launch({ env, githubProfileDir: undefined })).promise;
    expect(outcome.aggregated).toBe("native");
    expect(env.GH_TOKEN).toBe("synthetic-native-token");
  });
});
