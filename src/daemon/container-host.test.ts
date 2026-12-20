import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boxSessionBusAddress,
  distroboxTestEnv,
  hostUserBusAddress,
  selectTestTransport,
  setHostUserRuntime,
} from "../test-utils/container-host-fs.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { resolveContainerHostServiceBlock } from "./container-host.js";

const runFiles = vi.hoisted(() => new Map<string, string>());
const resolveSystemdUserTransport = vi.hoisted(() => vi.fn());

vi.mock("./systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-user-transport.js")>()),
  resolveSystemdUserTransport,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { withHostUserRuntime } = await import("../test-utils/container-host-fs.js");
  const isRunFile = (file: unknown): file is string =>
    typeof file === "string" && file.startsWith("/run/.");
  return {
    ...withHostUserRuntime(actual),
    existsSync: (file: Parameters<typeof actual.existsSync>[0]) =>
      isRunFile(file) ? runFiles.has(file) : actual.existsSync(file),
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const [file] = args;
      if (!isRunFile(file)) {
        return actual.readFileSync(...args);
      }
      const text = runFiles.get(file);
      if (text === undefined) {
        throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
      }
      return text;
    },
  };
});

const podmanContainerEnv = 'engine="podman-5.4.0"\nname="dev-box"\nid="abc"\nrootless=1\n';
const toolboxEnv = {
  TOOLBOX_PATH: "/usr/bin/toolbox",
  XDG_RUNTIME_DIR: distroboxTestEnv.XDG_RUNTIME_DIR,
};

function enterToolbox(containerEnv = podmanContainerEnv) {
  runFiles.set("/run/.containerenv", containerEnv);
  runFiles.set("/run/.toolboxenv", "");
}

function block(
  env: NodeJS.ProcessEnv,
  overrides: Partial<Parameters<typeof resolveContainerHostServiceBlock>[0]> = {},
) {
  return resolveContainerHostServiceBlock({ service: "gateway", env, ...overrides });
}

describe("resolveContainerHostServiceBlock", () => {
  beforeEach(() => {
    mockProcessPlatform("linux");
    setHostUserRuntime("shared");
    resolveSystemdUserTransport.mockReset().mockImplementation(selectTestTransport);
  });

  afterEach(() => {
    runFiles.clear();
    setHostUserRuntime("absent");
    vi.restoreAllMocks();
  });

  it("refuses a Gateway install in a distrobox that shares the host's user runtime, whichever engine runs it", async () => {
    const result = await block(distroboxTestEnv);

    expect(result?.message).toBe(
      'Gateway install blocked: OpenClaw is running inside the distrobox container "dev-box". ' +
        "This container shares the host's systemd user manager, so the service would run on the host, outside the container. " +
        "Install it with a wrapper that enters the container, or run the install on the host.",
    );
    expect(result?.hints).toEqual([
      "Create an executable wrapper in your home folder that enters the container with /usr/bin/distrobox-enter -n dev-box -- and runs the CLI's absolute path inside it. " +
        "Follow the docs recipe, which hands the service's environment over on standard input so credentials stay off command lines.",
      "Then run: openclaw gateway install --wrapper <wrapper>",
      "See https://docs.openclaw.ai/cli/gateway/service#install-inside-distrobox-or-toolbx",
    ]);
  });

  it("refuses a node install inside Toolbx by the container name Podman recorded", async () => {
    enterToolbox();

    const result = await block(toolboxEnv, { service: "node" });

    expect(result?.message).toMatch(/^Node install blocked: .* Toolbx container "dev-box"\./u);
    expect(result?.hints[0]).toMatch(
      /^Create an executable wrapper in your home folder that enters the container with \/usr\/bin\/toolbox run --container dev-box and /u,
    );
    expect(result?.hints[0]).toMatch(
      / Toolbx's toolbox run keeps Podman as a child process, so stopping the service may leave OpenClaw running in the container\.$/u,
    );
    expect(result?.hints[1]).toBe("Then run: OPENCLAW_WRAPPER=<wrapper> openclaw node install");
  });

  it("keeps the active profile in the suggested install command", async () => {
    const result = await block({ ...distroboxTestEnv, OPENCLAW_PROFILE: "work" });

    expect(result?.hints[1]).toBe(
      "Then run: openclaw --profile work gateway install --wrapper <wrapper>",
    );
  });

  it("allows installs that a wrapper starts and installs on other platforms", async () => {
    expect(await block(distroboxTestEnv, { wrapperPath: "/home/me/bin/openclaw-box" })).toBe(
      undefined,
    );
    mockProcessPlatform("darwin");
    expect(await block(distroboxTestEnv)).toBe(undefined);
  });

  it("allows containers with their own user runtime, such as distrobox --init boxes", async () => {
    setHostUserRuntime("private");
    enterToolbox();

    expect(await block(distroboxTestEnv)).toBe(undefined);
    expect(await block(toolboxEnv)).toBe(undefined);
  });

  it("follows an explicit session bus to the host's manager even when the runtime folder is private", async () => {
    setHostUserRuntime("private");
    const ownBus = `unix:path=${distroboxTestEnv.XDG_RUNTIME_DIR}/bus`;

    expect(
      (await block({ ...distroboxTestEnv, DBUS_SESSION_BUS_ADDRESS: hostUserBusAddress }))?.message,
    ).toMatch(/^Gateway install blocked: /u);
    expect(await block({ ...distroboxTestEnv, DBUS_SESSION_BUS_ADDRESS: ownBus })).toBe(undefined);
  });

  const privateEndpoints = [
    ["pathname", boxSessionBusAddress],
    ["abstract", "unix:abstract=/tmp/dbus-box"],
  ] as const;

  it.each(privateEndpoints)(
    "allows a private %s endpoint that answers ahead of a host fallback in the bus address list",
    async (_kind, privateEndpoint) => {
      setHostUserRuntime("private");
      const env = {
        ...distroboxTestEnv,
        DBUS_SESSION_BUS_ADDRESS: `${privateEndpoint};${hostUserBusAddress}`,
      };

      expect(await block(env)).toBe(undefined);
    },
  );

  it.each(privateEndpoints)(
    "refuses when a private %s endpoint is silent and the host fallback answers",
    async (_kind, privateEndpoint) => {
      setHostUserRuntime("private");
      const runtimeDir = distroboxTestEnv.XDG_RUNTIME_DIR;
      resolveSystemdUserTransport.mockImplementation(async (env: NodeJS.ProcessEnv) =>
        env.DBUS_SESSION_BUS_ADDRESS === privateEndpoint
          ? { kind: "runtime-bus", address: `unix:path=${runtimeDir}/bus`, runtimeDir }
          : selectTestTransport(env),
      );

      const result = await block({
        ...distroboxTestEnv,
        DBUS_SESSION_BUS_ADDRESS: `${privateEndpoint};${hostUserBusAddress}`,
      });

      expect(result?.message).toMatch(/^Gateway install blocked: /u);
    },
  );

  it("allows shells that carried container variables out to the host", async () => {
    setHostUserRuntime("absent");
    enterToolbox();

    expect(await block(distroboxTestEnv)).toBe(undefined);
    expect(await block(toolboxEnv)).toBe(undefined);
  });

  it("allows a private manager the transport selects ahead of the host's runtime bus", async () => {
    const env = { ...distroboxTestEnv, DBUS_SESSION_BUS_ADDRESS: boxSessionBusAddress };

    expect(await block(env)).toBe(undefined);
    expect(resolveSystemdUserTransport).toHaveBeenCalledWith(env);
  });

  it("classifies the /run/user route the transport falls back to when XDG_RUNTIME_DIR is unset", async () => {
    const runtimeDir = distroboxTestEnv.XDG_RUNTIME_DIR;
    resolveSystemdUserTransport.mockResolvedValueOnce({
      kind: "runtime-bus",
      address: `unix:path=${runtimeDir}/bus`,
      runtimeDir,
    });

    const env = { ...distroboxTestEnv, XDG_RUNTIME_DIR: undefined };

    expect((await block(env))?.message).toMatch(/^Gateway install blocked: /u);
    expect(resolveSystemdUserTransport).toHaveBeenCalledWith(env);
  });

  it("allows installs when no user manager route is selected or only the machine route answers", async () => {
    resolveSystemdUserTransport.mockRejectedValueOnce(new Error("no user manager"));
    expect(await block(distroboxTestEnv)).toBe(undefined);

    resolveSystemdUserTransport.mockResolvedValueOnce({ kind: "machine", user: "me" });
    expect(await block(distroboxTestEnv)).toBe(undefined);
  });

  it("ignores relative tool paths and a Toolbx container without a recorded name", async () => {
    enterToolbox();
    expect(await block({ ...distroboxTestEnv, DISTROBOX_ENTER_PATH: "distrobox-enter" })).toBe(
      undefined,
    );

    enterToolbox('engine="podman"\n');
    expect(await block(toolboxEnv)).toBe(undefined);
  });
});
