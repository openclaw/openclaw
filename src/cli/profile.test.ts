import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatCliCommand,
  formatRecoveryCommand,
  setRecoveryProfileReplay,
} from "./command-format.js";
import {
  applyCliProfileEnv,
  createRecoveryProfileReplay,
  getSelectedCliProfile,
  parseCliProfileArgs,
} from "./profile.js";

function inheritedEnv(profile = "main", overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const stateDir = `/home/peter/.openclaw${profile === "default" ? "" : `-${profile}`}`;
  return {
    OPENCLAW_PROFILE: profile,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    ...overrides,
  };
}

function selectProfile(env: NodeJS.ProcessEnv, profile = "work") {
  applyCliProfileEnv({ profile, env, homedir: () => "/home/peter" });
}

const selectorKeys = [
  "OPENCLAW_LAUNCHD_LABEL",
  "OPENCLAW_SYSTEMD_UNIT",
  "OPENCLAW_WINDOWS_TASK_NAME",
];
const gatewaySelectors = ["ai.openclaw.main", "openclaw-gateway-main", "OpenClaw Gateway (main)"];
const nodeSelectors = ["ai.openclaw.node", "openclaw-node.service", "OpenClaw Node"];

function serviceEnv(selectors: string[], kind?: string, port?: string) {
  return inheritedEnv("main", {
    ...Object.fromEntries(selectorKeys.map((key, i) => [key, selectors[i]])),
    ...(kind ? { OPENCLAW_SERVICE_MARKER: "openclaw", OPENCLAW_SERVICE_KIND: kind } : {}),
    ...(port ? { OPENCLAW_GATEWAY_PORT: port } : {}),
  });
}

describe("parseCliProfileArgs", () => {
  const argv = (args: string) => ["node", "openclaw", ...args.split(" ")];
  it.each<[string, string | null, string?]>([
    ["--no-color gateway --dev --allow-unconfigured", null],
    ["qa matrix --profile fast --fail-fast", null],
    ["qa run --profile=release --output qa-report.md", "release", "qa run --output qa-report.md"],
  ])(
    "selects the root profile without consuming command-local flags: %j",
    (args, profile, remaining = args) => {
      expect(parseCliProfileArgs(argv(args))).toEqual({
        ok: true,
        profile,
        argv: argv(remaining),
      });
    },
  );

  it.each<[string, string | null]>([
    ["pair work:ABCD-EFGH", "work"],
    ["pair --yes work:abcdefgh", "work"],
    ["--profile work pair work:ABCD-EFGH", "work"],
    ["pair -- work:ABCD-EFGH", "work"],
    ["pair --timeout 5000 work:ABCD-EFGH", "work"],
    ["pair ABCD-EFGH", null],
    ["status work:ABCD-EFGH", null],
    ["--container demo pair work:ABCD-EFGH", null],
  ])("routes a pairing code to the profile it names: %s", (args, profile) => {
    expect(parseCliProfileArgs(argv(args))).toMatchObject({ ok: true, profile });
  });

  it("leaves a pairing code to the container a caller already selected", () => {
    expect(parseCliProfileArgs(argv("pair work:ABCD-EFGH"), "demo")).toMatchObject({
      ok: true,
      profile: null,
    });
  });

  it.each([
    "pair ../x:ABCD-EFGH",
    "pair :ABCD-EFGH",
    "--profile home pair work:ABCD-EFGH",
    "--profile home pair -- work:ABCD-EFGH",
  ])("rejects a pairing code whose profile is invalid or contradicts --profile: %s", (args) => {
    expect(parseCliProfileArgs(argv(args)).ok).toBe(false);
  });

  it.each(["--profile", "--dev --profile work status", "--profile work --dev status"])(
    "rejects invalid profile options: %s",
    (args) => {
      expect(parseCliProfileArgs(argv(args)).ok).toBe(false);
    },
  );
});

describe("applyCliProfileEnv", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("remembers the profile selected for this process only", () => {
    vi.stubEnv("OPENCLAW_PROFILE", "exported");
    vi.stubEnv("OPENCLAW_STATE_DIR", "/custom");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "/custom/openclaw.json");
    const before = getSelectedCliProfile();
    selectProfile({}, "other");
    expect(getSelectedCliProfile()).toBe(before);
    selectProfile(process.env);
    expect(getSelectedCliProfile()).toBe("work");
  });

  const workStateDir = path.join(path.resolve("/home/peter"), ".openclaw-work");
  it.each<[string, NodeJS.ProcessEnv, string, NodeJS.ProcessEnv]>([
    [
      "explicit paths",
      { OPENCLAW_PROFILE: "prod", OPENCLAW_STATE_DIR: "/custom", OPENCLAW_GATEWAY_PORT: "19099" },
      "dev",
      {
        OPENCLAW_PROFILE: "dev",
        OPENCLAW_STATE_DIR: "/custom",
        OPENCLAW_GATEWAY_PORT: "19099",
        OPENCLAW_CONFIG_PATH: path.join("/custom", "openclaw.json"),
      },
    ],
    [
      "unmarked default profile",
      inheritedEnv("default", { OPENCLAW_PROFILE: undefined }),
      "work",
      inheritedEnv("work", {
        OPENCLAW_STATE_DIR: workStateDir,
        OPENCLAW_CONFIG_PATH: path.join(workStateDir, "openclaw.json"),
      }),
    ],
    ["case-distinct profile", inheritedEnv("Main"), "main", inheritedEnv("main")],
  ])("switches %s without leaking another profile's paths", (_name, env, profile, expected) => {
    selectProfile(env, profile);
    expect(env).toEqual(expected);
  });

  it.each([
    ["gateway", "dev", "19001", undefined],
    ["node", "work", "19999", nodeSelectors],
    [undefined, "work", undefined, undefined],
  ] as const)("isolates profiles from %s service selectors", (kind, profile, port, selectors) => {
    const env = serviceEnv(
      kind === "node" ? nodeSelectors : gatewaySelectors,
      kind,
      kind === "node" ? "19999" : kind === "gateway" ? "18789" : undefined,
    );
    if (kind === "gateway") {
      env.OPENCLAW_SYSTEMD_UNIT += ".service";
    }
    selectProfile(env, profile);
    expect(selectorKeys.map((key) => env[key])).toEqual(
      selectors ?? [undefined, undefined, undefined],
    );
    expect(env.OPENCLAW_GATEWAY_PORT).toBe(port);
    if (kind === "gateway") {
      expect(env).toMatchObject({
        OPENCLAW_PROFILE: "dev",
        OPENCLAW_STATE_DIR: "/home/peter/.openclaw-dev",
      });
      expect(env.OPENCLAW_CONFIG_PATH).toBeUndefined();
    }
  });
});

describe("formatCliCommand", () => {
  it.each<[string, NodeJS.ProcessEnv, string?]>([
    ["openclaw doctor --fix", { OPENCLAW_PROFILE: "Default" }],
    ["openclaw doctor --fix", { OPENCLAW_PROFILE: "bad profile" }],
    ["openclaw --dev doctor", { OPENCLAW_PROFILE: "dev" }],
    [
      "openclaw doctor --fix",
      { OPENCLAW_PROFILE: "  jbopenclaw  " },
      "openclaw --profile jbopenclaw doctor --fix",
    ],
    ["openclaw gateway status --deep", { OPENCLAW_CONTAINER_HINT: "demo; rm -rf /" }],
    ["npx openclaw@2026.10.1 gateway status", { OPENCLAW_CONTAINER_HINT: "demo" }],
    ["openclaw@2026.10.1 doctor --fix", { OPENCLAW_PROFILE: "work" }],
    ["openclaw-2026.10.1 status", { OPENCLAW_CONTAINER_HINT: "demo" }],
    ["openclaw-update --help", { OPENCLAW_PROFILE: "work" }],
    ["bunx openclaw@latest doctor", { OPENCLAW_CONTAINER_HINT: "demo" }],
    ["pnpm openclaw@latest doctor", { OPENCLAW_PROFILE: "work" }],
    [
      "pnpm openclaw plugins update telegram",
      { OPENCLAW_CONTAINER_HINT: "demo", OPENCLAW_PROFILE: "work" },
      "pnpm openclaw --container demo plugins update telegram",
    ],
  ])("formats %s with %j", (cmd, env, expected = cmd) => {
    expect(formatCliCommand(cmd, env)).toBe(expected);
  });
});

it("only repeats an inherited profile when the flag reaches the same state and config", () => {
  const command = "openclaw doctor --fix";
  const initial = { OPENCLAW_PROFILE: "work" };
  const flagged = "openclaw --profile work doctor --fix";
  const redirect = { ...initial, OPENCLAW_STATE_DIR: "work-data" };
  const alternate = { ...initial, OPENCLAW_CONFIG_PATH: "work.json" };
  expect(formatRecoveryCommand(command, redirect)).toBe(flagged);
  try {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    const home = path.resolve("profile-home");
    vi.stubEnv("OPENCLAW_HOME", home);
    setRecoveryProfileReplay(createRecoveryProfileReplay({ ...initial, OPENCLAW_HOME: home }));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "~/.openclaw-work/openclaw.json");
    expect(formatRecoveryCommand(command)).toBe(flagged);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw-work") + path.sep);
    expect(formatRecoveryCommand(command)).toBe(flagged);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    setRecoveryProfileReplay(createRecoveryProfileReplay(initial));
    expect(formatRecoveryCommand(command)).toBe(flagged);
    vi.stubEnv("OPENCLAW_STATE_DIR", redirect.OPENCLAW_STATE_DIR);
    expect(formatRecoveryCommand(command)).toBe(command);
    expect(formatRecoveryCommand(command, redirect)).toBe(flagged);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", "box");
    expect(formatRecoveryCommand(command)).toBe("openclaw --container box doctor --fix");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", alternate.OPENCLAW_CONFIG_PATH);
    expect(formatRecoveryCommand(command)).toBe(command);
    setRecoveryProfileReplay(createRecoveryProfileReplay(alternate));
    expect(formatRecoveryCommand(command)).toBe(flagged);
    setRecoveryProfileReplay(() => {
      throw new Error("Home directory unavailable");
    });
    expect(formatRecoveryCommand(command)).toBe(flagged);
  } finally {
    setRecoveryProfileReplay(undefined);
    vi.unstubAllEnvs();
  }
});
