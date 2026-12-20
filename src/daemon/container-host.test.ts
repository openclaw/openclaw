import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  distroboxTestEnv,
  hostUserBusAddress,
  setHostUserRuntime,
} from "../test-utils/container-host-fs.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { resolveContainerHostServiceBlock } from "./container-host.js";

const runFiles = vi.hoisted(() => new Map<string, string>());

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
  });

  afterEach(() => {
    runFiles.clear();
    setHostUserRuntime("absent");
    vi.restoreAllMocks();
  });

  it("refuses a Gateway install in a distrobox that shares the host's user runtime, whichever engine runs it", () => {
    const result = block(distroboxTestEnv);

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

  it("refuses a node install inside Toolbx by the container name Podman recorded", () => {
    enterToolbox();

    const result = block(toolboxEnv, { service: "node" });

    expect(result?.message).toMatch(/^Node install blocked: .* Toolbx container "dev-box"\./u);
    expect(result?.hints[0]).toMatch(
      /^Create an executable wrapper in your home folder that enters the container with \/usr\/bin\/toolbox run --container dev-box and /u,
    );
    expect(result?.hints[1]).toBe("Then run: OPENCLAW_WRAPPER=<wrapper> openclaw node install");
  });

  it("keeps the active profile in the suggested install command", () => {
    const result = block({ ...distroboxTestEnv, OPENCLAW_PROFILE: "work" });

    expect(result?.hints[1]).toBe(
      "Then run: openclaw --profile work gateway install --wrapper <wrapper>",
    );
  });

  it("allows installs that a wrapper starts and installs on other platforms", () => {
    expect(block(distroboxTestEnv, { wrapperPath: "/home/me/bin/openclaw-box" })).toBe(undefined);
    mockProcessPlatform("darwin");
    expect(block(distroboxTestEnv)).toBe(undefined);
  });

  it("allows containers with their own user runtime, such as distrobox --init boxes", () => {
    setHostUserRuntime("private");
    enterToolbox();

    expect(block(distroboxTestEnv)).toBe(undefined);
    expect(block(toolboxEnv)).toBe(undefined);
  });

  it("follows an explicit session bus to the host's manager even when the runtime folder is private", () => {
    setHostUserRuntime("private");
    const ownBus = `unix:path=${distroboxTestEnv.XDG_RUNTIME_DIR}/bus`;

    expect(
      block({ ...distroboxTestEnv, DBUS_SESSION_BUS_ADDRESS: hostUserBusAddress })?.message,
    ).toMatch(/^Gateway install blocked: /u);
    expect(block({ ...distroboxTestEnv, DBUS_SESSION_BUS_ADDRESS: ownBus })).toBe(undefined);
  });

  it("allows shells that carried container variables out to the host", () => {
    setHostUserRuntime("absent");
    enterToolbox();

    expect(block(distroboxTestEnv)).toBe(undefined);
    expect(block(toolboxEnv)).toBe(undefined);
  });

  it("falls back to the user's /run/user folder, as systemd does, when XDG_RUNTIME_DIR is unset", () => {
    expect(block({ ...distroboxTestEnv, XDG_RUNTIME_DIR: undefined })?.message).toMatch(
      /^Gateway install blocked: /u,
    );
    expect(block({ ...distroboxTestEnv, XDG_RUNTIME_DIR: "/run/user/missing-runtime" })).toBe(
      undefined,
    );
  });

  it("ignores relative tool paths and a Toolbx container without a recorded name", () => {
    enterToolbox();
    expect(block({ ...distroboxTestEnv, DISTROBOX_ENTER_PATH: "distrobox-enter" })).toBe(undefined);

    enterToolbox('engine="podman"\n');
    expect(block(toolboxEnv)).toBe(undefined);
  });
});
