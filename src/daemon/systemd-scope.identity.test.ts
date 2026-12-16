import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as native from "./exec-file.js";
import {
  ServiceOwnershipRefusalError,
  SystemdServiceAccountRefusalError,
  type SystemdServiceAccountMismatch,
} from "./service-inspection-error.js";
import * as manager from "./systemd-command-query.js";
import { createSystemdExecFixture, nativeExit } from "./systemd-exec.test-support.js";
import { findSystemdGatewayScope } from "./systemd-scope.js";
import * as serviceFiles from "./systemd-service-files.js";
import { findInstalledSystemdGatewayScope, isNonFatalSystemdInstallProbeError } from "./systemd.js";

const findServices = vi.hoisted(() =>
  vi.fn<typeof import("./inspect.js").findSystemGatewayServices>(async () => []),
);
vi.mock("./inspect.js", () => ({ findSystemGatewayServices: () => findServices() }));
const readCommand = vi.hoisted(() => ({ refusal: undefined as Error | undefined }));
vi.mock("./systemd-service-files.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./systemd-service-files.js")>();
  return {
    ...original,
    readSystemdServiceExecStart: (
      ...args: Parameters<typeof original.readSystemdServiceExecStart>
    ) =>
      readCommand.refusal
        ? Promise.reject(readCommand.refusal)
        : original.readSystemdServiceExecStart(...args),
  };
});
const { readSystemdServiceExecStart } = serviceFiles;
const HOME = "/tmp/openclaw-test-home";
const systemPath = (name: string) => `/etc/systemd/system/${name}.service`;
const userPath = (name: string) => `${HOME}/.config/systemd/user/${name}.service`;
const findScope = (profile?: string, override?: string) =>
  findInstalledSystemdGatewayScope({
    HOME,
    OPENCLAW_PROFILE: profile,
    OPENCLAW_SYSTEMD_UNIT: override,
  });
let files: string[];

function marker(name: string) {
  findServices.mockResolvedValueOnce([
    {
      platform: "linux",
      label: `${name}.service`,
      detail: `unit: ${systemPath(name)}`,
      sourcePath: systemPath(name),
      scope: "system",
      marker: "openclaw",
    },
  ]);
}

beforeEach(() => {
  vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation").mockResolvedValue({
    kind: "not-loaded",
  });
  vi.spyOn(native, "execFileUtf8").mockImplementation(
    createSystemdExecFixture(
      async () => {
        throw new Error("Unexpected native command during identity discovery");
      },
      { useScenarioResponse: false },
    ),
  );
  readCommand.refusal = undefined;
  files = [];
  findServices.mockReset().mockResolvedValue([]);
  vi.spyOn(fs, "access").mockImplementation(async (file) => {
    if (!files.includes(String(file))) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
  });
});
afterEach(() => vi.restoreAllMocks());

it.runIf(process.platform === "linux")(
  "skips the manager when neither systemd nor the unit exists",
  async () => {
    vi.spyOn(fs, "lstat").mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
    const query = vi
      .spyOn(manager, "createSystemdCommandQuery")
      .mockRejectedValue(new Error("unavailable"));
    const env = { HOME, OPENCLAW_SYSTEMD_UNIT: "fixture" };
    await expect(
      readSystemdServiceExecStart(env, { checkDeadline: () => 5000 }),
    ).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
    expect(findServices).toHaveBeenCalledOnce();
  },
);

it("stops comparing installation paths after the account lookup expires", async () => {
  const account = vi.spyOn(os, "userInfo");
  const resolve = vi.spyOn(fsSync.realpathSync, "native");
  const checkDeadline = () => {
    if (resolve.mock.calls.length) {
      throw new Error("expired");
    }
    return 100;
  };
  await expect(findSystemdGatewayScope({}, "system", { checkDeadline })).rejects.toThrow("expired");
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(account).toHaveBeenCalledTimes(1);
});

it("stops unit discovery after an expired user probe", async () => {
  const checkDeadline = () => {
    if (vi.mocked(fs.access).mock.calls.length) {
      throw new Error("expired");
    }
    return 100;
  };
  await expect(
    findInstalledSystemdGatewayScope({ HOME, OPENCLAW_SYSTEMD_UNIT: "fixture" }, { checkDeadline }),
  ).rejects.toThrow("expired");
  expect(fs.access).toHaveBeenCalledExactlyOnceWith(userPath("fixture"));
});

it.each([
  ["user", "EACCES"],
  ["system", "EACCES"],
])("reports %s unit inspection failure %s instead of absence", async (scope, code) => {
  const unitPath = (scope === "user" ? userPath : systemPath)("openclaw-gateway");
  const inspectionError = Object.assign(new Error("unit inspection failed"), { code });
  vi.spyOn(fs, "access").mockImplementation(async (file) => {
    throw String(file) === unitPath
      ? inspectionError
      : Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });

  await expect(findScope()).rejects.toBe(inspectionError);
});

type Source = "user" | "system" | "marker" | "aliases";
type SelectionCase = [string | undefined, string | undefined, string, Source, boolean?, string?];
const template = "openclaw@gateway.service";
const nodeName = "openclaw-node-work";
const aliases = ["openclaw-node", "openclaw-gateway", "openclaw-gateway-lisa"].map(userPath);
const selectionCases: SelectionCase[] = [
  [undefined, undefined, "openclaw", "marker"],
  ["lisa", undefined, "openclaw-lisa", "system"],
  ["lisa", "openclaw-node", "openclaw-node", "system"],
  ["lisa", "openclaw-gateway-lisa", "openclaw-gateway-lisa", "user"],
  [undefined, template, "openclaw@", "system"],
  [undefined, template, "openclaw@", "marker"],
  ["lisa", undefined, "openclaw-darlene", "marker", false],
  ["Lisa", undefined, "openclaw-gateway-lisa", "marker", false],
  [undefined, undefined, "my-custom-gateway", "marker", false],
  [undefined, "my-gateway", "my-gateway@", "marker", false],
  [undefined, "my-gateway", "my-gateway@gateway", "marker", false],
  [undefined, template, "openclaw@other", "marker", false],
  [undefined, "openclaw-node", "openclaw-darlene", "marker", false],
  ["node", undefined, "", "aliases", false],
  ["gateway", undefined, "", "aliases", false],
  ["gateway-lisa", undefined, "", "aliases", false],
  ...(["user", "system"] as const).flatMap((scope): SelectionCase[] => [
    ["node-work", undefined, nodeName, scope, true, "gateway"],
    ["node-work", undefined, nodeName, scope, false, "node"],
    ["work", nodeName, nodeName, scope, true, "node"],
  ]),
];
it.each(selectionCases)(
  "selects only the owned identity: profile=%s override=%s name=%s source=%s found=%s kind=%s",
  async (profile, override, name, source, found, kind) => {
    if (name === "openclaw@") {
      const account = { username: "other", uid: 1000, gid: 1000, homedir: HOME, shell: "/bin/sh" };
      vi.spyOn(os, "userInfo").mockReturnValue(account);
    }
    const scope = source === "user" ? "user" : "system";
    const unitPath = (scope === "user" ? userPath : systemPath)(name);
    files = source === "aliases" ? aliases : source === "marker" ? [] : [unitPath];
    if (source === "marker") {
      marker(name);
    }
    if (source !== "aliases") {
      vi.spyOn(fs, "readFile").mockResolvedValue(
        `[Service]\nExecStart=/usr/bin/openclaw gateway\nEnvironment=OPENCLAW_SERVICE_KIND=${kind ?? "gateway"}\n`,
      );
    }
    const selected = {
      scope,
      unitName: name === "openclaw@" ? template : `${name}.service`,
      unitPath,
    };
    await expect(findScope(profile, override)).resolves.toEqual(found !== false ? selected : null);
  },
);

it.each(["browser", "gateway", "different basename", "template"])(
  "checks the manager-selected file for a marker-discovered %s",
  async (scenario) => {
    vi.mocked(serviceFiles.readSystemdServiceCommandLocation).mockRestore();
    const templated = scenario === "template";
    const name = templated ? "openclaw@" : "openclaw";
    vi.spyOn(os, "userInfo").mockReturnValue({
      username: "other",
      uid: 1000,
      gid: 1000,
      homedir: HOME,
      shell: "/bin/sh",
    });
    marker(name);
    const fragment = `/run/systemd/system/${scenario === "different basename" ? "unrelated" : name}.service`;
    const argv =
      scenario === "browser"
        ? ["/snap/bin/chromium", "--headless"]
        : ["/usr/bin/openclaw", "gateway"];
    const property = (type: string, data: unknown) => ({ type, data });
    vi.mocked(native.execFileUtf8).mockImplementation(async (_command, args) => {
      if (args.includes("GetNameOwner")) {
        return nativeExit(JSON.stringify(property("s", [":1.42"])));
      }
      if (args.includes("GetConnectionUnixUser")) {
        return nativeExit(JSON.stringify(property("u", [0])));
      }
      if (args.includes("LoadUnit")) {
        return nativeExit(JSON.stringify(property("o", ["/org/freedesktop/systemd1/unit/legacy"])));
      }
      const properties: Record<string, unknown> = {
        FragmentPath: property("s", fragment),
        DropInPaths: property("as", []),
        NeedDaemonReload: property("b", false),
        LoadState: property("s", "loaded"),
        UnitFileState: property("s", "disabled"),
        ActiveState: property("s", "inactive"),
        CanStart: property("b", true),
        RefuseManualStart: property("b", false),
        ExecStart: property("a(sasbttttuii)", [[argv[0], argv, false, 0, 0, 0, 0, 0, 0, 0]]),
        WorkingDirectory: property("s", ""),
      };
      const index = args.findIndex((arg) => /\.(Unit|Service)$/.test(arg));
      if (index < 0) {
        throw new Error("Unexpected native metadata query");
      }
      return nativeExit(
        args
          .slice(index + 1)
          .map((key) => JSON.stringify(properties[key]))
          .join("\n"),
      );
    });
    vi.spyOn(fs, "readFile").mockImplementation(async (file) => {
      if (file === fragment) {
        return scenario === "browser"
          ? "[Service]\nExecStart=/snap/bin/chromium --headless\n"
          : "[Service]\nExecStart=/usr/bin/openclaw gateway\n";
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    await expect(findSystemdGatewayScope({ HOME }, "system")).resolves.toEqual(
      scenario === "gateway" || templated
        ? {
            scope: "system",
            unitName: templated ? "openclaw@other.service" : "openclaw.service",
            unitPath: fragment,
          }
        : null,
    );
  },
);

const skippedUnit: SystemdServiceAccountMismatch = {
  unitName: "company-gateway.service",
  unitPath: systemPath("company-gateway"),
  serviceUser: "openclaw",
  programArguments: ["/usr/bin/node", "/usr/lib/node_modules/openclaw/dist/index.js", "gateway"],
  workingDirectory: "",
};
it.each([
  [new SystemdServiceAccountRefusalError(skippedUnit), [skippedUnit]],
  [new ServiceOwnershipRefusalError("systemd-account-refused"), []],
])(
  "still skips a custom unit run by another account and reports what it saw",
  async (refusal, expected) => {
    readCommand.refusal = refusal;
    marker("company-gateway");
    const reported: SystemdServiceAccountMismatch[] = [];
    const env = { HOME: os.userInfo().homedir };

    await expect(
      findInstalledSystemdGatewayScope(env, { onAccountMismatch: (seen) => reported.push(seen) }),
    ).resolves.toBeNull();
    expect(reported).toEqual(expected);
  },
);

it("accepts legacy command-failure install probes", () => {
  expect(
    isNonFatalSystemdInstallProbeError(
      new Error("Command failed: systemctl --user is-enabled openclaw-gateway.service"),
    ),
  ).toBe(true);
});
