import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const busctl = vi.hoisted(() => vi.fn());
vi.mock("./exec-file.js", () => ({ execFileUtf8: vi.fn() }));
vi.mock("./systemd-exec.js", async (original) => ({
  ...(await original<typeof import("./systemd-exec.js")>()),
  execBusctlUser: busctl,
  execBusctlSystem: (...args: unknown[]) => busctl(undefined, ...args),
  bindSystemdManagerOwner: vi.fn(),
}));

import { previewNodeRuntime } from "../node-host/installed-version-selection.js";
import { execFileUtf8 } from "./exec-file.js";
import * as nodes from "./node-service.js";
import { assertDaemonRuntimePinDefinition } from "./runtime-pin-state.js";
import {
  hasGatewayServiceEnvironmentOverride,
  hasGatewayServiceLauncherOverride,
} from "./service-types.js";
import {
  buildSystemdManagerPropertyOutput,
  buildSystemdUnitPropertyOutput,
  createMockGatewayService,
} from "./service.test-helpers.js";
import { createSystemdCommandQuery as createQuery } from "./systemd-command-query.js";
import { readSystemdServiceExecStart } from "./systemd-service-files.js";
import { SYSTEMD_FILESYSTEM_MAPPINGS } from "./systemd-state-identity.js";
import { buildSystemdUnit } from "./systemd-unit.js";
import {
  systemdManagerVersionProbe,
  systemdOperatorBusFixtures,
} from "./systemd-user-bus.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
let queryEnv: { HOME: string; XDG_RUNTIME_DIR: string; DBUS_SESSION_BUS_ADDRESS: string };
const unitName = "openclaw-gateway.service";
const callArgs = ["call", "org.test", "/unitName", "org.test.Manager", "LoadUnit", "s", unitName];
const unavailable = () => new Error("inspection unavailable");
const reader = (options?: Parameters<typeof createQuery>[2]) =>
  createQuery(queryEnv, unitName, options, unavailable);
const query = async (options?: Parameters<typeof createQuery>[2]) =>
  (await reader(options)).query(callArgs, ["o"]);
const success = (stdout: string) => ({ code: 0, termination: "exit" as const, stdout, stderr: "" });
const failure = (stderr: string) => ({ ...success(""), code: 1, stderr });
const unsupported = failure("busctl: unrecognized option '--json=short'");

beforeEach(() => {
  busctl.mockReset();
  const home = dirs.make("openclaw-command-query-");
  queryEnv = {
    HOME: home,
    XDG_RUNTIME_DIR: path.join(home, "runtime"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/bus`,
  };
  vi.mocked(execFileUtf8).mockReset().mockImplementation(systemdManagerVersionProbe);
});
afterEach(() => vi.restoreAllMocks());

it.each(["before query", "during query"])("names the expired probe: %s", async (phase) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const commandReader = await createQuery(
    queryEnv,
    unitName,
    {
      timeoutMs: 100,
      systemdReadTarget: {
        scope: "system",
        unitName,
        unitPath: `/etc/systemd/system/${unitName}`,
      },
    },
    unavailable,
  );
  busctl.mockImplementation(async () => {
    now = 101;
    return success('o "/unit"');
  });
  if (phase === "before query") {
    now = 101;
  }
  await expect(commandReader.query(callArgs, ["o"])).rejects.toThrow(
    /Stalled check: (?:effective command LoadUnit|busctl call .* LoadUnit)\./,
  );
});

it("does not infer ownership from expanded specifiers or normalized working directories", async () => {
  const home = queryEnv.HOME;
  const unit = path.join(home, ".config/systemd/user", unitName);
  const workingDirectory = `${home}/Open Claw`;
  await fs.mkdir(path.dirname(unit), { recursive: true });
  await fs.writeFile(
    unit,
    [
      "[Service]",
      "ExecStart=%h/bin/openclaw gateway --unit %n",
      "WorkingDirectory=-%h/Open Claw",
      "Environment=OPENCLAW_HOME=%h/openclaw UNIT_NAME=%n",
      "[X-Backup]",
      "ExecStart=/old/openclaw gateway",
    ].join("\n"),
  );
  busctl.mockImplementation(async (_env, args: string[]) =>
    success(
      args.includes("LoadUnit")
        ? JSON.stringify({ type: "o", data: ["/unit"] })
        : args.includes("org.freedesktop.systemd1.Unit")
          ? buildSystemdUnitPropertyOutput({ fragmentPath: unit })
          : buildSystemdManagerPropertyOutput({
              programArguments: [`${home}/bin/openclaw`, "gateway", "--unit", unitName],
              workingDirectory: `!${workingDirectory}`,
              environment: [`OPENCLAW_HOME=${home}/openclaw`, `UNIT_NAME=${unitName}`],
            }),
    ),
  );

  const definition = (name: string) => ({
    programArguments: [`${home}/bin/openclaw`, "gateway", "--unit", name],
    workingDirectory,
    environment: { OPENCLAW_HOME: `${home}/openclaw`, UNIT_NAME: name },
    environmentValueSources: { OPENCLAW_HOME: "inline", UNIT_NAME: "inline" },
  });
  const command = await readSystemdServiceExecStart(queryEnv);
  expect(command).toEqual({
    ...definition(unitName),
    managedDefinition: definition("%n"),
    managedOverrides: {},
    sourcePath: unit,
    definitionPaths: [unit],
  });
  expect(hasGatewayServiceLauncherOverride(command)).toBe(false);
  expect(hasGatewayServiceEnvironmentOverride(command, ["UNIT_NAME"])).toBe(false);
});

it("previews an installed but unloaded node without loading its unit", async () => {
  const unit = "openclaw-node.service";
  busctl.mockImplementation(async (_env, args: string[]) =>
    args.includes("GetUnitFileState")
      ? success(JSON.stringify({ type: "s", data: ["enabled"] }))
      : failure("Call failed: Unit openclaw-node.service not loaded."),
  );
  vi.spyOn(nodes, "resolveNodeService").mockReturnValue(
    createMockGatewayService({
      readCommand: (env, options) =>
        readSystemdServiceExecStart(env, {
          ...options,
          systemdReadTarget: {
            scope: "user",
            unitName: unit,
            unitPath: path.join(queryEnv.HOME, unit),
          },
        }),
    }),
  );
  const note = await previewNodeRuntime(queryEnv, "2026.12.19", {
    root: queryEnv.HOME,
    nodeLauncherTransport: "byte-pipe-v1",
  });
  expect(note).toContain("Next node start: unknown");
  expect(busctl.mock.calls.map(([, args]) => args.at(-3))).toEqual(["GetUnit", "GetUnitFileState"]);
});

it.each(["inherited", "overridden", "unavailable", "unset"])(
  "inspects a user service with %s manager state",
  async (scenario) => {
    const unit = path.join(queryEnv.HOME, ".config/systemd/user", unitName);
    const file = path.join(queryEnv.HOME, "node.env");
    if (scenario === "overridden") {
      await fs.writeFile(file, "OPENCLAW_STATE_DIR=/from-file\n");
    }
    const property = (type: string, data: unknown) => JSON.stringify({ type, data });
    busctl.mockImplementation(async (_env, args: string[]) => {
      if (args.includes("LoadUnit")) {
        return success(property("o", ["/unit"]));
      }
      if (args.includes("org.freedesktop.systemd1.Unit")) {
        return success(buildSystemdUnitPropertyOutput({ fragmentPath: unit }));
      }
      if (args.includes("PAMName")) {
        return success(
          [
            property("s", ""),
            ...Object.values(SYSTEMD_FILESYSTEM_MAPPINGS).map((type) =>
              property(type, type === "s" ? "" : []),
            ),
            property("b", false),
            property("s", "no"),
            property("as", []),
          ].join("\n"),
        );
      }
      if (args.includes("org.freedesktop.systemd1.Manager")) {
        return scenario === "unavailable"
          ? failure("Unavailable")
          : success(
              property("as", [
                "HOME=/other",
                "OPENCLAW_STATE_DIR=/from-manager",
                "OPENCLAW_PROFILE=work",
                "UNRELATED=ignored",
              ]),
            );
      }
      return success(
        buildSystemdManagerPropertyOutput({
          programArguments: ["/usr/bin/node", "/opt/openclaw.mjs", "node", "run"],
          environment: ["HOME=/from-unit"],
          environmentFiles: scenario === "overridden" ? [[file, false]] : [],
          unsetEnvironment:
            scenario === "unset"
              ? ["OPENCLAW_PROFILE", "HOME", "OPENCLAW_STATE_DIR"]
              : ["OPENCLAW_PROFILE=work"],
        }),
      );
    });
    const command = await readSystemdServiceExecStart(queryEnv, {
      requireEffective: true,
      inspectStateIdentity: true,
      systemdReadTarget: { scope: "user", unitName, unitPath: unit },
    });
    if (scenario === "unavailable" || scenario === "unset") {
      expect(command?.stateIdentityUnverified).toBe(true);
    } else {
      expect(command?.stateIdentityUnverified).toBeUndefined();
      expect(command?.environment).toEqual({
        HOME: "/from-unit",
        OPENCLAW_STATE_DIR: scenario === "overridden" ? "/from-file" : "/from-manager",
      });
    }
  },
);

describe("systemd command query legacy compatibility", () => {
  it.each(
    [
      { name: "empty", text: "", wire: '""' },
      { name: "ASCII", text: "gateway value", wire: '"gateway value"' },
      { name: "literal escapes", text: "'\"\\n", wire: String.raw`"\'\"\\n"` },
      { name: "controls", text: "\x07\b\f\n\r\t\v", wire: String.raw`"\a\b\f\n\r\t\v"` },
      {
        name: "Unicode",
        text: "\uFEFFcafé 🐙",
        wire: String.raw`"\357\273\277caf\303\251 \360\237\220\231"`,
      },
      {
        name: "combined",
        text: "\uFEFFcafé 🐙 \x07\b\f\n\r\t\v'\"\\n",
        wire: String.raw`"\357\273\277caf\303\251 \360\237\220\231 \a\b\f\n\r\t\v\'\"\\n"`,
      },
    ].flatMap(({ name, text, wire }) =>
      [
        { signature: "s", property: "WorkingDirectory", data: wire, value: text },
        {
          signature: "as",
          property: "Environment",
          data: `2 ${wire} "tail"`,
          value: [text, "tail"],
        },
        {
          signature: "a(sb)",
          property: "EnvironmentFiles",
          data: `2 ${wire} false "tail" true`,
          value: [
            [text, false],
            ["tail", true],
          ],
        },
        {
          signature: "a(sasbttttuii)",
          property: "ExecStart",
          data: `2 ${wire} 2 ${wire} "tail" false 1 2 3 4 5 -6 7 "tail" 0 true 8 9 10 11 12 13 -14`,
          value: [
            [text, [text, "tail"], false, 1, 2, 3, 4, 5, -6, 7],
            ["tail", [], true, 8, 9, 10, 11, 12, 13, -14],
          ],
        },
      ].map((entry) => ({
        name,
        signature: entry.signature,
        property: entry.property,
        data: entry.data,
        value: entry.value,
      })),
    ),
  )(
    "preserves $name values through legacy $signature negotiation",
    async ({ signature, property, data, value }) => {
      const args = [
        "get-property",
        "org.freedesktop.systemd1",
        "/unit",
        "org.freedesktop.systemd1.Service",
        property,
      ];
      busctl
        .mockResolvedValueOnce(unsupported)
        .mockResolvedValue(success(`${signature} ${data}\n`));
      const commandReader = await reader();

      await expect(commandReader.query(args, [signature])).resolves.toEqual([value]);
      await expect(commandReader.query(args, [signature])).resolves.toEqual([value]);
      expect(busctl.mock.calls.map((call) => call[1])).toEqual([
        ["--json=short", ...args],
        args,
        args,
      ]);
    },
  );

  it("distinguishes the operator's manager exit transcript from an absent unit", async () => {
    const args = [...callArgs];
    args[4] = "GetUnitFileState";
    busctl.mockResolvedValue(failure(systemdOperatorBusFixtures.stale.getUnitFileState));
    await expect((await reader()).query(args, ["s"])).rejects.toMatchObject({
      reason: "systemd-user-bus-unavailable",
    });
    busctl.mockResolvedValue(failure(systemdOperatorBusFixtures.runtime.getUnitFileState));
    await expect((await reader()).query(args, ["s"])).resolves.toBeNull();
  });

  it("rejects a timed-out legacy reply even when its output is valid", async () => {
    busctl
      .mockResolvedValueOnce(unsupported)
      .mockResolvedValue({ ...success('o "/unitName"'), termination: "timeout" });
    await expect(query()).rejects.toThrow();
    expect(busctl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { first: 1000, retry: 0, budgets: [1000] },
    { first: 0, retry: 1000, budgets: [1000, 1000] },
  ])("shares the original call deadline: %j", async ({ first, retry, budgets }) => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    busctl
      .mockImplementationOnce(async () => {
        now += first;
        return unsupported;
      })
      .mockImplementationOnce(async () => {
        now += retry;
        return success('o "/unitName"');
      });
    await expect(query({ timeoutMs: 3000 })).rejects.toThrow();
    expect(busctl.mock.calls.map((call) => call[2])).toEqual(budgets);
  });

  it("preserves non-activating reads and rejects revoked inspection before retry", async () => {
    let current = true;
    const assertCurrent = vi.fn(() => {
      if (!current) {
        throw unavailable();
      }
    });
    const options = { requireLoaded: true, loadForInspection: { managerUid: 1234, assertCurrent } };
    const inspected = await reader(options);
    busctl.mockImplementationOnce(async () => {
      current = false;
      return unsupported;
    });
    await expect(inspected.query(callArgs, ["o"])).rejects.toThrow();
    expect(busctl).toHaveBeenCalledTimes(1);
    expect(busctl.mock.calls[0]?.[1]).toEqual(["--json=short", "--auto-start=no", ...callArgs]);
    expect(busctl.mock.calls[0]?.[3]).toBe(assertCurrent);
  });
});

it("matches a legacy runtime pin with default user cwd and resource-only drop-ins", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const env = {
    ...queryEnv,
    HOME: await fs.realpath(queryEnv.HOME),
    OPENCLAW_SYSTEMD_UNIT: "openclaw-legacy",
  };
  const unit = path.join(env.HOME, ".config/systemd/user/openclaw-legacy.service");
  const dropIn = unit + ".d/override.conf";
  const planned = { programArguments: ["/usr/bin/node", "gateway"] };
  await fs.mkdir(path.dirname(dropIn), { recursive: true });
  await fs.writeFile(unit, buildSystemdUnit(planned));
  await fs.writeFile(dropIn, "[Service]\nMemoryMax=1G\n");
  busctl.mockImplementation(async (_env, args: string[]) => {
    if (args.includes("--json=short")) {
      return unsupported;
    }
    if (args.includes("LoadUnit")) {
      return success('o "/org/freedesktop/systemd1/unit/openclaw_2dlegacy_2eservice"\n');
    }
    if (args.includes("org.freedesktop.systemd1.Unit")) {
      return success(
        `s ${JSON.stringify(unit)}\nas 1 ${JSON.stringify(dropIn)}\nb false\ns "loaded"\ns "enabled"\ns "active"\nb true\nb false\n`,
      );
    }
    return success(
      [
        'a(sasbttttuii) 1 "/usr/bin/node" 2 "/usr/bin/node" "gateway" false 0 0 0 0 0 0 0',
        `s ${JSON.stringify(env.HOME)}`,
        "as 0",
        "a(sb) 0",
        "as 0",
      ].join("\n"),
    );
  });
  const actual = await readSystemdServiceExecStart(env, { requireEffective: true });
  expect(actual?.workingDirectory).toBe(env.HOME);
  expect(() => assertDaemonRuntimePinDefinition(planned, actual)).not.toThrow();
  expect(hasGatewayServiceLauncherOverride(actual)).toBe(false);
});
