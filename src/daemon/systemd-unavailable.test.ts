import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as processExec from "../process/exec.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { execFileUtf8 } from "./exec-file.js";
import { isLaunchctlNotLoaded } from "./launchd-exec.js";
import type { GatewayServiceEnv } from "./service-types.js";
import {
  assertSystemdAvailable as assertAvailable,
  isSystemctlAvailable as isAvailable,
  isSystemdUserServiceAvailable as isUserAvailable,
  execSystemctl,
  execSystemctlUser,
  systemdInspectionError,
} from "./systemd-exec.js";
import { stageSystemdService, uninstallSystemdService } from "./systemd-install.js";
import {
  restartSystemdService,
  stopSystemdService,
  uninstallUserSystemdGatewayUnit as uninstallUser,
} from "./systemd-lifecycle.js";
import { findSystemdGatewayScope } from "./systemd-scope.js";
import {
  classifySystemdUnavailableDetail as classify,
  isSystemctlMissingDetail,
  isSystemdNotBooted,
} from "./systemd-unavailable.js";
import { resolveSystemdUserTransport } from "./systemd-user-transport.js";

function captureOutput() {
  const chunks: Buffer[] = [];
  const stdout = new PassThrough();
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  return { stdout, output: () => Buffer.concat(chunks).toString() };
}
const generic = "generic_unavailable";

describe.skipIf(process.platform === "win32")("systemd boot evidence", () => {
  const dirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.restoreAllMocks());
  it.each(["missing", "file", "directory", "symlink", "EACCES", "ENOTDIR"] as const)(
    "treats %s as affirmative absence only when known not booted",
    async (scenario) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const home = dirs.make("openclaw-systemd-boot-");
      const file = path.join(home, "marker");
      await fs.writeFile(file, "not a directory");
      const link = path.join(home, "link");
      await fs.symlink(home, link);
      const target = scenario === "directory" ? home : scenario === "symlink" ? link : file;
      const entry = await fs.lstat(target);
      const lstat = fs.lstat;
      vi.spyOn(fs, "lstat").mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
        if (args[0] !== "/run/systemd/system") {
          return await lstat(...args);
        }
        if (scenario === "missing" || scenario === "EACCES" || scenario === "ENOTDIR") {
          throw Object.assign(new Error(scenario), {
            code: scenario === "missing" ? "ENOENT" : scenario,
          });
        }
        return entry;
      });
      expect(await isSystemdNotBooted()).toBe(scenario === "missing" || scenario === "file");
    },
  );
});

it("classifies missing systemctl details", () => {
  expect(isSystemctlMissingDetail("spawn systemctl ENOENT")).toBe(true);
  expect(classify("systemctl not available")).toBe("missing_systemctl");
});

it("classifies generic systemd-unavailable details", () => {
  expect(classify("System has not been booted with systemd as init system")).toBe(generic);
  expect(classify("not supported on this host")).toBe(generic);
});
describe.skipIf(process.platform === "win32")("systemd process availability", () => {
  const dirs = useAutoCleanupTempDirTracker(afterEach);
  let dir: string;
  let env: GatewayServiceEnv;
  beforeEach(async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    dir = dirs.make("openclaw-systemctl-");
    const address = `unix:path=${path.join(dir, "bus")}`;
    env = { HOME: dir, PATH: dir, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: address };
    await commandFixture(
      "busctl",
      `#!/bin/sh
case "$*" in
*" LoadUnit "*)
  for unit in "$@"; do :; done
  printf 'Call failed: Unit %s not found.\\n' "$unit" >&2; exit 1 ;;
esac
[ "$*" = "--user --auto-start=no get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager Version" ] || exit 91
printf 's "252.39"\\n'
`,
    );
  });
  afterEach(() => vi.restoreAllMocks());
  async function commandFixture(command: "systemctl" | "busctl", script: string) {
    await fs.writeFile(path.join(dir, `${command}.sh`), script, { mode: 0o600 });
    await fs.symlink(
      fileURLToPath(new URL("../../test/fixtures/service-manager-command.sh", import.meta.url)),
      path.join(dir, command),
    );
  }
  async function writeUnit(unitName: string, definition: string) {
    const unitPath = path.join(dir, ".config/systemd/user", unitName);
    await fs.mkdir(path.dirname(unitPath), { recursive: true });
    await fs.writeFile(unitPath, definition);
    return unitPath;
  }
  const calls = async () =>
    (await fs.readFile(path.join(dir, "systemctl.calls"), "utf8")).trim().split("\n");
  const absent = (file: string) => expect(fs.access(file)).rejects.toHaveProperty("code", "ENOENT");
  async function cleanupCommand(disable: string, enabled = "") {
    await commandFixture(
      "systemctl",
      `#!/bin/sh
printf "%s\\n" "$*" >> "$HOME/systemctl.calls"
case " $* " in
*" status "*|*" --version "*) kill -TERM $$ ;;
*" --property=FragmentPath,LoadState "*) printf 'LoadState=not-found\\n' ;;
${enabled}
*" disable "*) ${disable} ;;
esac`,
    );
  }

  it.each([
    { probe: "show", scope: "user" },
    { probe: "show", scope: "system" },
  ])("sanitizes failed $scope $probe diagnostics", async ({ probe, scope }) => {
    const script =
      "#!/bin/sh\nprintf '\\033[31mFailed to connect to user bus\\033[0m\\nPRIVATE_SECOND_LINE\\n' >&2\nexit 7\n";
    await commandFixture("systemctl", script);
    const result =
      scope === "user"
        ? await execSystemctlUser(env, [probe, "openclaw-gateway.service"], 5000)
        : await execSystemctl([probe, "openclaw-gateway.service"], env, 5000);
    const error = systemdInspectionError(result, "inspection failed");
    expect(error.message).toContain(
      `systemctl --${scope} ${probe}: exit 7; Failed to connect to user bus`,
    );
    expect(error.message).not.toContain("PRIVATE_SECOND_LINE");
    expect(error.message).not.toContain("\u001b");
  });

  it("rejects unavailable systemctl with EACCES", async () => {
    await fs.writeFile(path.join(dir, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    expect([await isAvailable(env), await isUserAvailable(env)]).toEqual([false, false]);
    await expect(assertAvailable(env)).rejects.toThrow("service-manager check could not start");

    const result = await execFileUtf8("systemctl", ["private-argument"], { env });
    expect(result).toMatchObject({ stdout: "", code: 1, errorCode: "EACCES" });
    expect(result.stderr).not.toContain("private-argument");
    expect(isLaunchctlNotLoaded(result)).toBe(false);
  });

  it.each([
    { output: "running", code: 0, available: true },
    { output: "degraded", code: 1, available: true },
    { output: "Failed to connect to bus: No medium found", code: 1, available: false },
  ])("preserves manager status $output", async ({ output, code, available }) => {
    await commandFixture("systemctl", `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit ${code}\n`);
    await expect(isAvailable(env)).resolves.toBe(true);
    await expect(isUserAvailable(env)).resolves.toBe(available);
    if (available) {
      await expect(assertAvailable(env)).resolves.toBeUndefined();
    } else {
      await expect(assertAvailable(env)).rejects.toMatchObject({
        reason: "systemd-user-bus-unavailable",
      });
    }
  });

  it.each(["timeout", "signal"])("rejects partial status after %s", async (termination) => {
    const script = `#!/bin/sh\nprintf 'Could not find service\\n'\n${termination === "timeout" ? "exec /bin/sleep 10" : "kill -TERM $$"}\n`;
    await commandFixture("systemctl", script);
    const timeout = termination === "timeout" ? 500 : undefined;
    await resolveSystemdUserTransport(env);
    const runAfterOutput = async <T>(run: () => Promise<T>): Promise<T> => {
      if (termination !== "timeout") {
        return await run();
      }
      const ready = createDeferredCore();
      const runCommand = processExec.runCommandWithTimeout;
      const commandSpy = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation((argv, options) =>
          runCommand(argv, {
            ...(typeof options === "number" ? { timeoutMs: options } : options),
            onOutputChunk: (_chunk, stream) => {
              if (stream === "stdout" && argv[0] === "systemctl") {
                ready.resolve();
              }
            },
          }),
        );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = run();
      try {
        await ready.promise;
        await vi.advanceTimersByTimeAsync(500);
        await vi.advanceTimersToNextTimerAsync();
        return await result;
      } finally {
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
        commandSpy.mockRestore();
        await result.catch(() => undefined);
      }
    };
    await runAfterOutput(() =>
      expect(assertAvailable(env, timeout)).rejects.toThrow(
        termination === "timeout"
          ? "systemd manager inspection deadline expired"
          : "systemctl --user status: signal; Command was terminated by SIGTERM",
      ),
    );
    const result = await runAfterOutput(() =>
      execFileUtf8("systemctl", ["--user", "status"], { env, timeout, killSignal: "SIGKILL" }),
    );
    expect(result).toMatchObject({
      stdout: "Could not find service\n",
      termination,
      stderr: expect.stringContaining(
        termination === "timeout" ? "Command timed out" : "Command was terminated by SIGTERM",
      ),
    });
    expect(result.code).not.toBe(0);
    expect(isLaunchctlNotLoaded(result)).toBe(false);
    if (termination === "signal") {
      expect([await isAvailable(env), await isUserAvailable(env)]).toEqual([true, false]);
    }
  });

  describe.each(["clawdbot", "openclaw"])("%s cleanup", (prefix) => {
    const unitName = `${prefix}-gateway.service`;
    it.each(["failure", "success", "missing"])("cleanup %s", async (mode) => {
      const disableFails = mode === "failure";
      env = { ...env, OPENCLAW_SYSTEMD_UNIT: unitName };
      const definition = "[Unit]\nDescription=Gateway cleanup fixture\n";
      const unitPath = await writeUnit(unitName, definition);
      const backup = "[Unit]\nDescription=Previous Gateway\n";
      await fs.writeFile(`${unitPath}.bak`, backup);
      if (mode !== "missing") {
        await cleanupCommand(
          `test -f "$HOME/.config/systemd/user/${unitName}" || exit 98\n${disableFails ? "kill -TERM $$" : "exit 0"}`,
          '*" is-enabled "*) printf "enabled\\n" ;;',
        );
      }
      const { stdout, output } = captureOutput();
      const removal = uninstallUser({
        env,
        stdout,
        target: { scope: "user", unitName, unitPath },
      });
      if (disableFails) {
        await expect(removal).rejects.toThrow("systemctl disable failed:");
        await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(definition);
        await expect(fs.readFile(`${unitPath}.bak`, "utf8")).resolves.toBe(backup);
        expect(output()).not.toContain("Removed");
      } else {
        const result = await removal;
        if (mode === "missing") {
          expect(result).toMatchObject({ unitName, unitPath, removed: true, disabled: false });
        }
        await absent(unitPath);
        await absent(`${unitPath}.bak`);
        expect(output()).toContain("Removed");
      }
      if (mode === "missing") {
        await absent(path.join(dir, "systemctl.calls"));
        expect(output()).toContain("systemctl unavailable");
      } else {
        const recorded = await calls();
        expect(recorded).toContain(`--user disable --now ${unitName}`);
        expect(recorded.includes("--user daemon-reload")).toBe(!disableFails);
        expect(output()).not.toContain("systemctl unavailable");
      }
    });
  });

  async function fragmentCommand(
    unitName: string,
    fragment: string,
    inspection?: string,
    programArguments = ["/usr/bin/openclaw", "gateway"],
    dropInPaths: string[] = [],
  ) {
    const property = (type: string, data: unknown) => JSON.stringify({ type, data });
    const unitProperties = [
      property("s", fragment),
      property("as", dropInPaths),
      property("b", false),
      property("s", "loaded"),
      property("s", "disabled"),
      property("s", "inactive"),
      property("b", true),
      property("b", false),
    ].join("\n");
    const serviceProperties = [
      property("a(sasbttttuii)", [
        [programArguments[0], programArguments, false, 0, 0, 0, 0, 0, 0, 0],
      ]),
      property("s", ""),
    ].join("\n");
    const missing =
      inspection &&
      !inspection.includes("kill") &&
      (inspection.includes("LoadState=not-found") || inspection.includes("could not be found"));
    const load = missing
      ? `printf 'Call failed: Unit ${unitName} not found.\\n' >&2; exit 1`
      : (inspection ??
        `printf '%s\\n' '${property("o", ["/org/freedesktop/systemd1/unit/legacy"])}'`);
    await fs.writeFile(
      path.join(dir, "busctl.sh"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/busctl.calls"
case "$*" in
*" org.freedesktop.systemd1.Manager Version") printf 's "252.39"\\n' ;;
*" LoadUnit s ${unitName}") ${load} ;;
*" GetUnit s ${unitName}") printf 'Call failed: Unit ${unitName} not loaded.\\n' >&2; exit 1 ;;
*" org.freedesktop.systemd1.Unit "*) printf '%s\\n' '${unitProperties}' ;;
*" org.freedesktop.systemd1.Service "*) printf '%s\\n' '${serviceProperties}' ;;
*) exit 91 ;;
esac
`,
    );
    await commandFixture(
      "systemctl",
      `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/systemctl.calls"
case "$*" in
"show --property=LoadState --value "*) printf 'not-found\\n' ;;
"show --property=UnitPath --value") printf '%s/system\\n' "$HOME" ;;
"--user show ${unitName} --property=FragmentPath,LoadState")
  ${inspection ?? `printf 'FragmentPath=%s\\nLoadState=loaded\\n' '${fragment}'`} ;;
"--user show --property=FragmentPath --value ${unitName}") printf '%s\\n' '${fragment}' ;;
*"--property=FragmentPath,LoadState") printf 'LoadState=not-found\\n' ;;
*"LoadState,TimeoutStopUSec") printf 'LoadState=loaded\\nTimeoutStopUSec=5s\\n' ;;
*"is-enabled"*) printf 'enabled\\n' ;;
esac
`,
    );
  }

  it.each(["uninstall", "stop", "restart"] as const)(
    "leaves the manager-selected browser unchanged during %s",
    async (action) => {
      env = { ...env, OPENCLAW_PROFILE: "browser" };
      const unitName = "openclaw-browser.service";
      const gateway = "[Service]\nExecStart=/usr/bin/openclaw gateway\n";
      const browser =
        "[Service]\nExecStart=/snap/bin/chromium --headless --remote-debugging-port=18800\n";
      const local = await writeUnit(unitName, gateway);
      const fragment = path.join(dir, "not-found", unitName);
      await fs.mkdir(path.dirname(fragment));
      await fs.writeFile(`${local}.bak`, gateway);
      await fs.writeFile(fragment, browser);
      await fs.writeFile(`${fragment}.bak`, browser);
      await fragmentCommand(unitName, fragment, undefined, ["/snap/bin/chromium", "--headless"]);
      const args = { env, stdout: captureOutput().stdout };
      await withEnvAsync({ PATH: dir, HOME: dir }, async () => {
        if (action === "uninstall") {
          await uninstallSystemdService(args);
        } else if (action === "stop") {
          await stopSystemdService(args);
        } else {
          await restartSystemdService(args);
        }
      });
      const recorded = await calls();
      for (const mutation of ["disable --now", "stop", "restart"]) {
        expect(recorded).not.toContain(`--user ${mutation} ${unitName}`);
      }
      for (const [file, contents] of [
        [local, gateway],
        [fragment, browser],
      ] as const) {
        await expect(fs.readFile(file, "utf8")).resolves.toBe(contents);
        await expect(fs.readFile(`${file}.bak`, "utf8")).resolves.toBe(contents);
      }
    },
  );

  it("removes the manager-selected Gateway instead of a same-name local browser", async () => {
    env = { ...env, OPENCLAW_PROFILE: "browser" };
    const unitName = "openclaw-browser.service";
    const browser = "[Service]\nExecStart=/snap/bin/chromium --headless\n";
    const local = await writeUnit(unitName, browser);
    const fragment = path.join(dir, unitName);
    await fs.writeFile(`${local}.bak`, browser);
    await fs.writeFile(fragment, "[Service]\nExecStart=/usr/bin/openclaw gateway\n");
    await fs.writeFile(`${fragment}.bak`, "previous Gateway");
    await fragmentCommand(unitName, fragment);

    await uninstallSystemdService({ env, stdout: captureOutput().stdout });

    expect(await calls()).toContain(`--user disable --now ${unitName}`);
    await absent(fragment);
    await absent(`${fragment}.bak`);
    await expect(fs.readFile(local, "utf8")).resolves.toBe(browser);
    await expect(fs.readFile(`${local}.bak`, "utf8")).resolves.toBe(browser);
  });

  it.each(["chromium", "wrapper", "client", "broken-runtime", "shell-gateway", "shell-chromium"])(
    "respects the effective %s override on a marked legacy Gateway",
    async (kind) => {
      env = { ...env, OPENCLAW_PROFILE: "browser" };
      const unitName = "openclaw-browser.service";
      const definition =
        "[Service]\nExecStart=/usr/bin/openclaw gateway\nEnvironment=OPENCLAW_SERVICE_MARKER=openclaw OPENCLAW_SERVICE_KIND=gateway\n";
      const unitPath = await writeUnit(unitName, definition);
      await fs.writeFile(`${unitPath}.bak`, definition);
      const dropIn = path.join(`${unitPath}.d`, "override.conf");
      await fs.mkdir(path.dirname(dropIn));
      const shellCommand =
        kind === "shell-gateway"
          ? "/usr/bin/openclaw gateway run"
          : kind === "shell-chromium"
            ? "/snap/bin/chromium --headless"
            : undefined;
      const argv = shellCommand
        ? ["/bin/sh", "-c", shellCommand]
        : kind === "chromium"
          ? ["/snap/bin/chromium", "--headless", "--remote-debugging-port=18800"]
          : kind === "client"
            ? ["/opt/company/secrets-shim", "gateway", "status"]
            : kind === "broken-runtime"
              ? ["/missing/node", "/missing/openclaw/dist/index.js", "gateway"]
              : ["/opt/company/secrets-shim", "gateway", "run", "--port", "18800"];
      const commandLine = shellCommand ? `/bin/sh -c '${shellCommand}'` : argv.join(" ");
      const override = `[Service]\nExecStart=\nExecStart=${commandLine}\n`;
      await fs.writeFile(dropIn, override);
      await fragmentCommand(unitName, unitPath, undefined, argv, [dropIn]);

      const removable = kind === "wrapper" || kind === "broken-runtime" || kind === "shell-gateway";
      const removal = uninstallSystemdService({ env, stdout: captureOutput().stdout });
      if (removable) {
        await removal;
      } else {
        await expect(removal).rejects.toThrow("The service was left unchanged");
        await expect(
          stageSystemdService({
            env,
            stdout: captureOutput().stdout,
            programArguments: ["/usr/bin/openclaw", "gateway"],
          }),
        ).rejects.toThrow("The service was left unchanged");
        await absent(path.join(path.dirname(unitPath), "openclaw-gateway-browser.service"));
      }

      if (!removable) {
        expect(await calls()).not.toContain(`--user disable --now ${unitName}`);
        await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(definition);
        await expect(fs.readFile(`${unitPath}.bak`, "utf8")).resolves.toBe(definition);
      } else {
        expect(await calls()).toContain(`--user disable --now ${unitName}`);
        await absent(unitPath);
        await absent(`${unitPath}.bak`);
      }
      await expect(fs.readFile(dropIn, "utf8")).resolves.toBe(override);
      const queries = await fs.readFile(path.join(dir, "busctl.calls"), "utf8");
      for (const property of ["Environment", "EnvironmentFiles", "User"]) {
        expect(queries.split(/\s+/)).not.toContain(property);
      }
    },
  );

  it.each(["not-found", "missing detail", "missing command"])(
    "discovers the local legacy Gateway after %s",
    async (missing) => {
      env = { ...env, OPENCLAW_PROFILE: "lisa" };
      const unitName = "openclaw-lisa.service";
      const unitPath = await writeUnit(
        unitName,
        "[Service]\n  ExecStart = /usr/bin/openclaw gateway  \n",
      );
      if (missing === "missing command") {
        await fs.unlink(path.join(dir, "busctl"));
      } else {
        await fragmentCommand(
          unitName,
          "",
          missing === "not-found"
            ? "printf 'LoadState=not-found\\n'"
            : "printf 'Unit openclaw-lisa.service could not be found.\\n' >&2; exit 1",
        );
      }
      await expect(findSystemdGatewayScope(env, "user")).resolves.toEqual({
        scope: "user",
        unitName,
        unitPath,
      });
      await fs.access(unitPath);
    },
  );

  it.each(["empty", "failed", "signal", "unreadable", "permission"])(
    "refuses legacy removal after %s manager inspection",
    async (scenario) => {
      env = { ...env, OPENCLAW_PROFILE: "lisa" };
      const unitName = "openclaw-lisa.service";
      const gateway = "[Service]\nExecStart=/usr/bin/openclaw gateway\n";
      const local = await writeUnit(unitName, gateway);
      await fs.writeFile(`${local}.bak`, gateway);
      const inspection =
        scenario === "empty"
          ? "exit 0"
          : scenario === "failed"
            ? "printf 'Access denied\\n' >&2; exit 1"
            : scenario === "signal"
              ? "printf 'LoadState=not-found\\n'; kill -TERM $$"
              : undefined;
      await fragmentCommand(unitName, path.join(dir, "missing", unitName), inspection);
      if (scenario === "permission") {
        await fs.writeFile(path.join(dir, "systemctl.calls"), "");
        await fs.unlink(path.join(dir, "busctl"));
        await fs.writeFile(path.join(dir, "busctl"), "#!/bin/sh\nexit 0\n", { mode: 0o600 });
        await expect(findSystemdGatewayScope(env, "user")).rejects.toMatchObject({
          reason: "service-manager-access-denied",
        });
      }

      await expect(
        uninstallSystemdService({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow();

      expect(await calls()).not.toContain(`--user disable --now ${unitName}`);
      await expect(fs.readFile(local, "utf8")).resolves.toBe(gateway);
      await expect(fs.readFile(`${local}.bak`, "utf8")).resolves.toBe(gateway);
    },
  );

  it.each([false, true])("requires matching profile discovery: %s", async (matches) => {
    env = { ...env, OPENCLAW_PROFILE: "lisa" };
    const unitName = "openclaw-lisa.service";
    const definition =
      "[Unit]\nDescription=OpenClaw Gateway (profile: lisa)\n[Service]\nExecStart=/usr/bin/openclaw gateway\n";
    const unitPath = await writeUnit(unitName, definition);
    await fs.writeFile(`${unitPath}.bak`, "[Unit]\nDescription=Previous gateway\n");
    if (matches) {
      await cleanupCommand("exit 0");
    }
    const { stdout, output } = captureOutput();
    const name = matches ? unitName : "openclaw-gateway-lisa.service";
    const unitFile = path.join(path.dirname(unitPath), name);
    const target = { scope: "user" as const, unitName: name, unitPath: unitFile };
    const removal = uninstallUser({ env, stdout, target });
    if (!matches) {
      await expect(removal).rejects.toThrow(
        /openclaw-gateway-lisa\.service changed to openclaw-lisa\.service/,
      );
      await fs.access(unitPath);
      return;
    }
    expect(await removal).toMatchObject({ unitName, unitPath, removed: true, disabled: true });
    await absent(unitPath);
    await absent(`${unitPath}.bak`);
    expect(await calls()).toContain("--user disable --now openclaw-lisa.service");
    expect(output()).toContain("Removed");
  });
});
