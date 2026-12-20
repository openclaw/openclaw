import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { resolveContainerHostServiceBlock } from "./container-host.js";

const runFiles = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const isRunFile = (file: unknown): file is string =>
    typeof file === "string" && file.startsWith("/run/.");
  return {
    ...actual,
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
const distroboxEnv = { DISTROBOX_ENTER_PATH: "/usr/bin/distrobox-enter", CONTAINER_ID: "dev-box" };
const toolboxEnv = { TOOLBOX_PATH: "/usr/bin/toolbox" };

function enterPodmanContainer(containerEnv = podmanContainerEnv) {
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
  });

  afterEach(() => {
    runFiles.clear();
    vi.restoreAllMocks();
  });

  it("refuses a Gateway install inside distrobox and names the host command that enters it", () => {
    enterPodmanContainer();

    const result = block(distroboxEnv);

    expect(result?.message).toBe(
      'Gateway install blocked: OpenClaw is running inside the distrobox container "dev-box". ' +
        "This container shares the host's systemd user manager, so the service would run on the host, outside the container. " +
        "Install it with a wrapper that enters the container, or run the install on the host.",
    );
    expect(result?.hints).toEqual([
      'Create an executable wrapper in your home folder that runs /usr/bin/distrobox-enter -n dev-box -- <openclaw> "$@" when the host starts it, where <openclaw> is the CLI\'s absolute path inside the container.',
      "Then run: openclaw gateway install --wrapper <wrapper>",
      "See https://docs.openclaw.ai/platforms/linux#distrobox-and-toolbx",
    ]);
  });

  it("refuses a node install inside Toolbx by the container name Podman recorded", () => {
    enterPodmanContainer();

    const result = block(toolboxEnv, { service: "node" });

    expect(result?.message).toMatch(/^Node install blocked: .* Toolbx container "dev-box"\./u);
    expect(result?.hints.slice(0, 2)).toEqual([
      'Create an executable wrapper in your home folder that runs /usr/bin/toolbox run --container dev-box <openclaw> "$@" when the host starts it, where <openclaw> is the CLI\'s absolute path inside the container.',
      "Then run: OPENCLAW_WRAPPER=<wrapper> openclaw node install",
    ]);
  });

  it("keeps the active profile in the suggested install command", () => {
    enterPodmanContainer();

    const result = block({ ...distroboxEnv, OPENCLAW_PROFILE: "work" });

    expect(result?.hints[1]).toBe(
      "Then run: openclaw --profile work gateway install --wrapper <wrapper>",
    );
  });

  it("allows installs that a wrapper starts and installs on other platforms", () => {
    enterPodmanContainer();

    expect(block(distroboxEnv, { wrapperPath: "/home/me/bin/openclaw-box" })).toBe(undefined);
    mockProcessPlatform("darwin");
    expect(block(distroboxEnv)).toBe(undefined);
  });

  it("allows plain Podman containers and shells that carried container variables outside", () => {
    expect(block(distroboxEnv)).toBe(undefined);
    expect(block(toolboxEnv)).toBe(undefined);
    runFiles.set("/run/.containerenv", podmanContainerEnv);
    expect(block({})).toBe(undefined);
  });

  it("ignores relative tool paths and a Toolbx container without a recorded name", () => {
    enterPodmanContainer();
    expect(block({ DISTROBOX_ENTER_PATH: "distrobox-enter", CONTAINER_ID: "dev-box" })).toBe(
      undefined,
    );

    enterPodmanContainer('engine="podman"\n');
    expect(block(toolboxEnv)).toBe(undefined);
  });
});
