import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import * as binaryDiscovery from "./crabbox-binary.js";
import * as managedBinary from "./crabbox-managed-binary.js";
import * as processRunner from "./crabbox-process.js";
import { createCrabboxProfileSuggestionsDiscovery } from "./crabbox-worker-profile-suggestion.js";
import { parseCrabboxProfile } from "./crabbox-worker-profile.js";
import { commandResult } from "./crabbox-worker-provider.test-support.js";

afterEach(() => vi.restoreAllMocks());

const coordinatorConfig = {
  provider: "aws",
  providerSelected: true,
  coordinator: "https://coordinator.example.test",
  brokerAuth: "configured",
};
function directConfig(explicit: string[]) {
  return {
    provider: "aws",
    providerSelected: true,
    providerStatus: {
      providers: Object.fromEntries(
        ["aws", "hetzner", "daytona"].map((provider) => [
          provider,
          { configuration: { state: explicit.includes(provider) ? "explicit" : "defaults_only" } },
        ]),
      ),
    },
  };
}

function backend(provider: string, overrides: Record<string, unknown> = {}) {
  return {
    provider,
    targets: ["linux"],
    features: ["ssh", "fixed-lease-id"],
    coordinator: "supported",
    classCatalog: {
      disposition: "mapped",
      profiles: [
        {
          class: "standard",
          target: "linux",
          architecture: "amd64",
          primary: { vcpu: 32, memory: { value: 64, unit: "GiB" } },
        },
        {
          class: "small",
          target: "linux",
          architecture: "amd64",
          primary: { vcpu: 8, memory: { value: 16, unit: "GiB" } },
        },
      ],
    },
    ...overrides,
  };
}

const catalog = [
  backend("aws", {
    targets: ["linux", "macos", "windows"],
    aliases: ["amazon"],
    classCatalog: {
      disposition: "mapped",
      profiles: [
        ...backend("aws").classCatalog.profiles,
        {
          class: "mac",
          target: "macos",
          architecture: "arm64",
          primary: { vcpu: 12, memory: { value: 32, unit: "GiB" } },
        },
      ],
    },
  }),
  backend("hetzner"),
  backend("daytona"),
  backend("apple-vm", { coordinator: "never" }),
  backend("legacy", { features: ["ssh"] }),
  backend("serve", { classCatalog: { disposition: "unmapped", profiles: [] } }),
];

const doctorReports: Record<string, unknown> = {
  aws: { ok: true, checks: [{ status: "ok", check: "provider", message: "ready" }] },
  hetzner: { ok: true, checks: [] },
  daytona: {
    ok: false,
    checks: [
      { status: "ok", check: "provider", message: "provider=daytona coordinator_secrets=ready" },
      {
        status: "failed",
        check: "daytona-fallback",
        message:
          "daytona_readiness=failed mutation=false Daytona configured snapshot snap-1 is not active (state=inactive)",
      },
    ],
  },
};

function fixture(config: unknown = coordinatorConfig) {
  const runCommand = vi.spyOn(processRunner, "runCrabboxProcess");
  runCommand.mockImplementation(async (argv) => {
    if (argv[1] === "config") {
      return commandResult({ stdout: JSON.stringify(config) });
    }
    if (argv[1] === "doctor") {
      const report = doctorReports[argv[3]!];
      return commandResult({
        stdout: `${JSON.stringify(report)}\n`,
        code: isOk(report) ? 0 : 1,
      });
    }
    return commandResult({ stdout: JSON.stringify(catalog) });
  });
  const warn = vi.fn();
  vi.spyOn(binaryDiscovery, "findCrabboxBinary").mockReturnValue(
    config === null ? undefined : "/fixture/crabbox",
  );
  vi.spyOn(managedBinary, "findManagedCrabboxBinary").mockResolvedValue(undefined);
  const listing = createCrabboxProfileSuggestionsDiscovery({ warn });
  const discover: typeof listing = async (params) => {
    let suggestions = await listing(params);
    for (let attempt = 0; attempt < 20 && suggestions.some(({ checking }) => checking); attempt++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      suggestions = await listing({ ...params, refresh: false });
    }
    return suggestions;
  };
  return { discover, listing, runCommand, warn };
}

function isOk(report: unknown) {
  return typeof report === "object" && report !== null && "ok" in report && report.ok === true;
}

function doctorCalls(runCommand: ReturnType<typeof fixture>["runCommand"]) {
  return runCommand.mock.calls.flatMap(([argv]) =>
    argv[1] === "doctor" && argv[3] !== undefined ? [argv[3]] : [],
  );
}

it("suggests every brokered backend with readiness and machine choices", async () => {
  const { discover, runCommand } = fixture();
  const suggestions = await discover({ profiles: {} });
  expect(suggestions.map(({ id, unavailableReason }) => [id, unavailableReason])).toEqual([
    ["aws", undefined],
    ["hetzner", undefined],
    ["daytona", "Daytona configured snapshot snap-1 is not active (state=inactive)"],
  ]);
  const aws = suggestions[0]!;
  expect(aws).toMatchObject({
    providerDisplayId: "aws",
    profile: {
      provider: "crabbox",
      install: "bundle",
      suspendAfter: "45m",
      readyWorkers: 0,
      settings: {
        provider: "aws",
        target: "linux",
        class: "small",
        ttl: "4h",
        idleTimeout: "45m",
        warmImage: true,
      },
    },
    operatingSystems: [
      { id: "linux", label: "Linux", default: true },
      { id: "macos", label: "macOS" },
    ],
  });
  expect(aws.machines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "small", cpu: 8, memoryGb: 16, os: "linux", default: true }),
      expect.objectContaining({ id: "standard", cpu: 32, memoryGb: 64, os: "linux" }),
    ]),
  );
  expect(parseCrabboxProfile(aws.profile.settings!)).toMatchObject({
    provider: "aws",
    class: "small",
    target: "linux",
  });
  expect(doctorCalls(runCommand).toSorted((left, right) => left.localeCompare(right))).toEqual([
    "aws",
    "daytona",
    "hetzner",
  ]);
  expect(runCommand.mock.calls.some(([argv]) => argv[1] === "warmup" || argv[1] === "run")).toBe(
    false,
  );
  expect(runCommand.mock.calls.filter(([argv]) => argv[1] === "providers")).toHaveLength(1);
});

it("uses explicitly configured backends without a coordinator", async () => {
  const { discover } = fixture(directConfig(["hetzner"]));
  expect((await discover({ profiles: {} })).map(({ id }) => id)).toEqual(["hetzner"]);
});

it.each([null, { ...coordinatorConfig, brokerAuth: "missing" }])(
  "offers nothing without a usable Crabbox: %j",
  async (config) => {
    const { discover, runCommand } = fixture(config);
    expect(await discover({ profiles: {} })).toEqual([]);
    expect(doctorCalls(runCommand)).toEqual([]);
    if (config === null) {
      expect(runCommand).not.toHaveBeenCalled();
    }
  },
);

it("hides covered backends and avoids configured profile ids", async () => {
  const { discover } = fixture();
  const suggestions = await discover({
    profiles: {
      mine: { provider: "crabbox", settings: { provider: "amazon" } },
      hetzner: { provider: "static-ssh" },
    },
  });
  expect(suggestions.map(({ id }) => id)).toEqual(["crabbox-hetzner", "daytona"]);
});

it.each([
  [undefined, undefined, 30_000],
  [750, undefined, 750],
  [75_000, undefined, 75_000],
  [0, undefined, 30_000],
  [75_000, 750, 750],
  [750, 75_000, 75_000],
  [750, 30_000, 30_000],
] as const)(
  "uses the current backend readiness limit on refresh (setting: %s, caller: %s)",
  async (setting, checkTimeoutMs, expected) => {
    const { listing, runCommand } = fixture();
    const params = { profiles: {}, id: "aws" };
    await listing({ ...params, refresh: true });
    runCommand.mockClear();
    await withEnvAsync(
      {
        OPENCLAW_TIMEOUTS: JSON.stringify({
          "gateway.cloud-backend-check": setting,
          "plugin.crabbox.console.doctor": 2_000,
          "plugin.crabbox.config-show": 3_000,
          "plugin.crabbox.machine-catalog": 4_000,
          "gateway.cloud-suggestions": 100,
        }),
      },
      async () => {
        await listing({ ...params, refresh: true, checkTimeoutMs });
        await listing(params);
      },
    );
    expect(runCommand.mock.calls.map(([argv, options]) => [argv[1], options.timeoutMs])).toEqual([
      ["config", 3_000],
      ["providers", 4_000],
      ["doctor", expected],
    ]);
  },
);

it("reports a stalled readiness check without hiding the backend", async () => {
  const { discover, runCommand } = fixture();
  runCommand.mockImplementation(async (argv) =>
    argv[1] === "doctor"
      ? { ...commandResult({ stdout: "" }), termination: "timeout" as const }
      : argv[1] === "config"
        ? commandResult({ stdout: JSON.stringify(coordinatorConfig) })
        : commandResult({ stdout: JSON.stringify([backend("hetzner")]) }),
  );
  expect(await discover({ profiles: {} })).toEqual([
    expect.objectContaining({
      id: "hetzner",
      unavailableReason:
        "Crabbox did not finish checking this backend. Refresh in a minute to try again.",
    }),
  ]);
});

it("retries failed or empty discovery and caches the catalog once it loads", async () => {
  const { discover, runCommand, warn } = fixture();
  runCommand.mockRejectedValueOnce(new Error("CLI unavailable"));
  expect(await discover({ profiles: {} })).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("CLI unavailable"));
  expect(await discover({ profiles: {} })).toHaveLength(3);
  const providerCalls = () =>
    runCommand.mock.calls.filter(([argv]) => argv[1] === "providers").length;
  const loaded = providerCalls();
  await discover({ profiles: {} });
  expect(providerCalls()).toBe(loaded);
  await discover({ profiles: {}, refresh: true });
  expect(providerCalls()).toBe(loaded + 1);
});

it("lists a backend added to Crabbox later and survives a failed reload", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const { discover, runCommand } = fixture();
  const original = runCommand.getMockImplementation()!;
  let listed = [backend("aws")];
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "providers"
      ? commandResult({ stdout: JSON.stringify(listed) })
      : original(argv, options),
  );
  const ids = async () => (await discover({ profiles: {} })).map(({ id }) => id);
  expect(await ids()).toEqual(["aws"]);
  listed = [backend("aws"), backend("hetzner")];
  now.mockReturnValue(1_000 + 60_000);
  expect(await ids()).toEqual(["aws", "hetzner"]);
  now.mockReturnValue(1_000 + 120_000);
  runCommand.mockRejectedValueOnce(new Error("CLI unavailable"));
  expect(await ids()).toEqual(["aws", "hetzner"]);
});

it("rechecks a ready backend in the background without hiding it", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const { discover, listing, runCommand } = fixture(directConfig(["hetzner"]));
  await discover({ profiles: {} });
  const original = runCommand.getMockImplementation()!;
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "doctor"
      ? commandResult({
          stdout: JSON.stringify({
            ok: false,
            checks: [{ status: "failed", check: "provider", message: "token expired" }],
          }),
          code: 1,
        })
      : original(argv, options),
  );
  now.mockReturnValue(1_000 + 5 * 60_000);
  const [during] = await listing({ profiles: {} });
  expect(during).toMatchObject({ id: "hetzner" });
  expect(during).not.toHaveProperty("checking");
  expect(during).not.toHaveProperty("unavailableReason");
  await vi.waitFor(async () => {
    const [after] = await listing({ profiles: {} });
    expect(after?.unavailableReason).toBe("token expired");
  });
});

it("retries discovery that found nothing usable, such as before sign-in", async () => {
  const { discover, runCommand } = fixture({ ...coordinatorConfig, brokerAuth: "missing" });
  expect(await discover({ profiles: {} })).toEqual([]);
  const original = runCommand.getMockImplementation()!;
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "config"
      ? commandResult({ stdout: JSON.stringify(coordinatorConfig) })
      : original(argv, options),
  );
  expect(await discover({ profiles: {} })).toHaveLength(3);
});

it("rechecks not-ready backends after a pause and never probes configured ones", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const { discover, runCommand } = fixture();
  const profiles = { mine: { provider: "crabbox", settings: { provider: "aws" } } };
  await discover({ profiles });
  expect(doctorCalls(runCommand).toSorted()).toEqual(["daytona", "hetzner"]);
  await discover({ profiles });
  expect(doctorCalls(runCommand)).toHaveLength(2);
  now.mockReturnValue(1_000 + 60_000);
  await discover({ profiles });
  expect(doctorCalls(runCommand).toSorted()).toEqual(["daytona", "daytona", "hetzner"]);
});

it("rechecks only the chosen backend when adoption refreshes discovery", async () => {
  const { discover, runCommand } = fixture();
  await discover({ profiles: {} });
  const before = doctorCalls(runCommand).length;
  const adopted = await discover({ profiles: {}, refresh: true, id: "hetzner" });
  expect(adopted.map(({ id }) => id)).toEqual(["hetzner"]);
  expect(doctorCalls(runCommand).slice(before)).toEqual(["hetzner"]);
});

it("reports the machine architecture for the install decision", async () => {
  const { discover } = fixture();
  const [aws] = await discover({ profiles: {} });
  expect(aws?.resolveSelection?.({}).nodeRuntimeTarget).toEqual({ platform: "linux", arch: "x64" });
  expect(aws?.resolveSelection?.({ os: "macos" }).nodeRuntimeTarget).toEqual({
    platform: "darwin",
    arch: "arm64",
  });
});

it("materializes the chosen operating system and machine into the saved profile", async () => {
  const { discover } = fixture();
  const aws = (await discover({ profiles: {} }))[0]!;
  expect(aws.resolveSelection?.({})).toEqual({
    profile: aws.profile,
    nodeRuntimeTarget: { platform: "linux", arch: "x64" },
  });
  expect(aws.machines?.filter((machine) => machine.os === "macos")).toEqual([
    expect.objectContaining({ id: "mac", default: true }),
  ]);
  expect(aws.operatingSystems?.map(({ id }) => id)).toEqual(["linux", "macos"]);
  expect(aws.resolveSelection?.({ os: "macos" })).toEqual({
    profile: {
      ...aws.profile,
      settings: { ...aws.profile.settings, target: "macos", class: "mac" },
    },
    nodeRuntimeTarget: { platform: "darwin", arch: "arm64" },
  });
  expect(() => aws.resolveSelection?.({ os: "macos", machine: "small" })).toThrow();
  expect(() => aws.resolveSelection?.({ os: "windows" })).toThrow();
  expect(aws.resolveSelection?.({ machine: "standard" })?.profile.settings).toMatchObject({
    target: "linux",
    class: "standard",
  });
});

it("saves Azure Sandbox sizes as the native machine type", async () => {
  const { discover, runCommand } = fixture();
  const original = runCommand.getMockImplementation()!;
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "providers"
      ? commandResult({
          stdout: JSON.stringify([
            backend("azure-sandbox", { classCatalog: { disposition: "unmapped", profiles: [] } }),
          ]),
        })
      : argv[1] === "doctor"
        ? commandResult({ stdout: JSON.stringify({ ok: true, checks: [] }) })
        : original(argv, options),
  );
  const [sandbox] = await discover({ profiles: {} });
  expect(sandbox?.profile.settings).toMatchObject({ provider: "azure-sandbox", target: "linux" });
  expect(sandbox?.profile.settings).not.toHaveProperty("class");
  const choice = sandbox!.machines!.find((machine) => machine.id === "1cpu-2gib")!;
  expect(sandbox!.resolveSelection?.({ machine: choice.id }).profile.settings).toMatchObject({
    type: "1cpu-2gib",
  });
  expect(
    parseCrabboxProfile(sandbox!.resolveSelection!({ machine: choice.id }).profile.settings!),
  ).toMatchObject({ type: "1cpu-2gib" });
});

it("advertises only operating systems that keep a size within the option limit", async () => {
  const { discover, runCommand } = fixture();
  const original = runCommand.getMockImplementation()!;
  const linuxClasses = Array.from({ length: 80 }, (_, index) => ({
    class: `class-${String(index).padStart(2, "0")}`,
    target: "linux",
    architecture: "amd64",
    primary: { vcpu: index + 1, memory: { value: (index + 1) * 2, unit: "GiB" } },
  }));
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "providers"
      ? commandResult({
          stdout: JSON.stringify([
            backend("hetzner", {
              targets: ["linux", "windows/wsl2"],
              classCatalog: {
                disposition: "mapped",
                profiles: [
                  ...linuxClasses,
                  {
                    class: "win",
                    target: "windows",
                    windowsMode: "wsl2",
                    architecture: "amd64",
                    primary: { vcpu: 4, memory: { value: 8, unit: "GiB" } },
                  },
                ],
              },
            }),
          ]),
        })
      : original(argv, options),
  );
  const [hetzner] = await discover({ profiles: {} });
  expect(hetzner?.machines).toHaveLength(64);
  expect(hetzner?.operatingSystems?.map(({ id }) => id)).toEqual(["linux"]);
});

it("never suggests native Windows, even when a backend offers nothing else", async () => {
  const { discover, runCommand } = fixture();
  const original = runCommand.getMockImplementation()!;
  const windows = (windowsMode: "normal" | "wsl2") => ({
    class: `win-${windowsMode}`,
    target: "windows",
    windowsMode,
    architecture: "amd64",
    primary: { vcpu: 4, memory: { value: 8, unit: "GiB" } },
  });
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "providers"
      ? commandResult({
          stdout: JSON.stringify([
            backend("aws", {
              targets: ["linux", "windows/wsl2", "windows/normal"],
              classCatalog: {
                disposition: "mapped",
                profiles: [
                  ...backend("aws").classCatalog.profiles,
                  windows("wsl2"),
                  windows("normal"),
                ],
              },
            }),
            backend("hetzner", {
              targets: ["windows/normal"],
              classCatalog: { disposition: "mapped", profiles: [windows("normal")] },
            }),
          ]),
        })
      : original(argv, options),
  );
  const suggestions = await discover({ profiles: {} });
  expect(suggestions.map(({ id }) => id)).toEqual(["aws"]);
  const aws = suggestions[0]!;
  expect(aws.operatingSystems?.map(({ id }) => id)).toEqual(["linux", "windows/wsl2"]);
  expect(aws.machines?.map(({ id }) => id)).not.toContain("win-normal");
  expect(aws.resolveSelection?.({ os: "windows/wsl2" }).profile.settings).toMatchObject({
    target: "windows/wsl2",
    class: "win-wsl2",
  });
  expect(() => aws.resolveSelection?.({ os: "windows/normal" })).toThrow();
});

it("lists unfinished backend checks as checking without waiting for them", async () => {
  const { listing, runCommand } = fixture();
  let finishAws: (() => void) | undefined;
  const fallback = runCommand.getMockImplementation()!;
  runCommand.mockImplementation(async (argv, options) =>
    argv[1] === "doctor" && argv[3] === "aws"
      ? await new Promise<Awaited<ReturnType<typeof fallback>>>((resolve) => {
          finishAws = () => resolve(fallback(argv, options));
        })
      : await fallback(argv, options),
  );
  const first = await listing({ profiles: {} });
  expect(first.find(({ id }) => id === "aws")).toMatchObject({
    unavailableReason: "Checking backend…",
    checking: true,
  });
  await vi.waitFor(async () => {
    const second = await listing({ profiles: {} });
    expect(second.find(({ id }) => id === "hetzner")?.checking).toBeUndefined();
    expect(second.find(({ id }) => id === "aws")?.checking).toBe(true);
  });
  finishAws!();
  await vi.waitFor(async () => {
    const third = await listing({ profiles: {} });
    expect(third.find(({ id }) => id === "aws")).not.toHaveProperty("unavailableReason");
  });
});

it("waits for the chosen backend's check when adopting it", async () => {
  const { listing } = fixture();
  const [daytona] = await listing({ profiles: {}, refresh: true, id: "daytona" });
  expect(daytona).toMatchObject({
    unavailableReason: "Daytona configured snapshot snap-1 is not active (state=inactive)",
  });
  expect(daytona).not.toHaveProperty("checking");
});

it("waits for fresh checks when adoption refreshes every backend", async () => {
  const { listing } = fixture();
  const suggestions = await listing({ profiles: {}, refresh: true });
  expect(suggestions.some(({ checking }) => checking)).toBe(false);
  expect(suggestions.find(({ id }) => id === "aws")).not.toHaveProperty("unavailableReason");
});

it("uses the Crabbox that OpenClaw installed when none is on PATH", async () => {
  const { discover, runCommand } = fixture();
  vi.mocked(binaryDiscovery.findCrabboxBinary).mockReturnValue(undefined);
  vi.mocked(managedBinary.findManagedCrabboxBinary).mockResolvedValue({
    binary: "/managed/crabbox",
    version: "1.0.0",
  });
  expect((await discover({ profiles: {} })).map(({ id }) => id)).toContain("aws");
  expect(new Set(runCommand.mock.calls.map(([argv]) => argv[0]))).toEqual(
    new Set(["/managed/crabbox"]),
  );
});

it("applies the configured limit to each backend check", async () => {
  const { discover, runCommand } = fixture();
  await discover({ profiles: {}, checkTimeoutMs: 90_000 });
  const checks = runCommand.mock.calls.filter(([argv]) => argv[1] === "doctor");
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.every(([, options]) => options?.timeoutMs === 90_000)).toBe(true);
});
