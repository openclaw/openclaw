import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as processExec from "../process/exec.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import {
  discoverGatewayBeacons,
  type GatewayBonjourBeacon,
  resolveGatewayDiscoveryEndpoint,
} from "./bonjour-discovery.js";

const WIDE_AREA_DOMAIN = "openclaw.internal.";

function mockCommands(
  platform: NodeJS.Platform,
  stdout:
    | Record<string, string>
    | ((...args: Parameters<typeof processExec.runCommandWithTimeout>) => string),
) {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const read = (...args: Parameters<typeof processExec.runCommandWithTimeout>) => {
    const value = typeof stdout === "function" ? stdout(...args) : stdout[args[0].join(" ")];
    if (value === undefined) {
      throw new Error(`unexpected argv: ${args[0].join(" ")}`);
    }
    return value;
  };
  return vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (...args) => ({
    stdout: read(...args),
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  }));
}

function getOnlyBeacon(beacons: readonly GatewayBonjourBeacon[]): GatewayBonjourBeacon {
  expect(beacons).toHaveLength(1);
  const beacon = beacons[0];
  if (!beacon) {
    throw new Error("Expected one beacon");
  }
  return beacon;
}

describe("bonjour-discovery", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_WIDE_AREA_DOMAIN", "");
  });

  afterEach(restoreMocksAndEnvs);

  it("discovers beacons on darwin across local + wide-area domains", async () => {
    const studioInstance = "Peter’s Mac Studio Gateway";
    const run = mockCommands("darwin", {
      "dns-sd -B _openclaw-gw._tcp local.":
        "Add 2 3 local. _openclaw-gw._tcp. Peter\\226\\128\\153s Mac Studio Gateway\nAdd 2 3 local. _openclaw-gw._tcp. Laptop Gateway\n",
      [`dns-sd -B _openclaw-gw._tcp ${WIDE_AREA_DOMAIN}`]: `Add 2 3 ${WIDE_AREA_DOMAIN} _openclaw-gw._tcp. Tailnet Gateway\n`,
      [`dns-sd -L ${studioInstance} _openclaw-gw._tcp local.`]: `${studioInstance}._openclaw-gw._tcp. can be reached at studio.local:18789\ntxtvers=1 displayName=Peter\\226\\128\\153s\\032Mac\\032Studio lanHost=studio.local gatewayPort=18789 sshPort=22\n`,
      "dns-sd -L Laptop Gateway _openclaw-gw._tcp local.":
        "Laptop Gateway._openclaw-gw._tcp. can be reached at laptop.local:18789\ntxtvers=1 displayName=Laptop lanHost=laptop.local gatewayPort=18789 sshPort=22\n",
      [`dns-sd -L Tailnet Gateway _openclaw-gw._tcp ${WIDE_AREA_DOMAIN}`]:
        "Tailnet Gateway._openclaw-gw._tcp. can be reached at tailnet.local:18789\ntxtvers=1 displayName=Tailnet lanHost=tailnet.local gatewayPort=18789 sshPort=22 tailnetDns=studio.tailnet.ts.net\n",
    });

    const beacons = await discoverGatewayBeacons({
      timeoutMs: 1234,
      wideAreaDomain: WIDE_AREA_DOMAIN,
    });

    expect(beacons).toHaveLength(3);
    expect(beacons.find((item) => item.instanceName === studioInstance)).toMatchObject({
      displayName: "Peter’s Mac Studio",
      txt: { displayName: "Peter’s Mac Studio" },
    });
    expect(beacons.map((b) => b.domain)).toEqual(
      expect.arrayContaining(["local.", WIDE_AREA_DOMAIN]),
    );

    const browseCalls = run.mock.calls.filter(([argv]) => argv[0] === "dns-sd" && argv[1] === "-B");
    expect(
      new Set(
        browseCalls.map(([, options]) =>
          typeof options === "number" ? options : options.timeoutMs,
        ),
      ),
    ).toEqual(new Set([1234]));
  });

  it("shares the caller deadline across DNS-SD resolutions and fallback discovery", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const budgets: number[] = [];
    const run = mockCommands("darwin", (argv, options) => {
      const timeoutMs = typeof options === "number" ? options : options.timeoutMs;
      if (argv[1] === "-B") {
        if (argv[3] !== "local.") {
          return "";
        }
        now = 100;
        return ["First", "Second", "Third"]
          .map((name) => `Add 2 3 local. _openclaw-gw._tcp. ${name}`)
          .join("\n");
      }
      if (argv[1] === "-L") {
        budgets.push(timeoutMs ?? 0);
        now += 200;
        return `${argv[2]} can be reached at gateway.local:18789`;
      }
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    });

    const beacons = await discoverGatewayBeacons({
      timeoutMs: 500,
      deadlineMs: 500,
      wideAreaDomain: WIDE_AREA_DOMAIN,
    });

    expect(beacons.map((beacon) => beacon.instanceName)).toEqual(["First", "Second"]);
    expect(budgets).toEqual([400, 200]);
    expect(run.mock.calls.every(([argv]) => argv[0] === "dns-sd")).toBe(true);
  });

  it.each(["darwin", "linux"] as const)(
    "rejects invalid advertised ports on %s",
    async (platform) => {
      mockCommands(platform, (argv) => {
        const domain = argv[3] ?? "";
        const txt =
          "txtvers=1 displayName=Broken gatewayPort=70000 sshPort=22x gatewayTls=yes gatewayTlsSha256=synthetic role=gateway transport=gateway";
        if (argv[0] === "avahi-browse") {
          return `= eth0 IPv4 Broken Gateway _openclaw-gw._tcp local.\n hostname = [broken.local]\n port = [70000]\n txt = [${txt
            .split(" ")
            .map((token) => `"${token}"`)
            .join(" ")}]`;
        }
        if (argv[0] === "dns-sd" && argv[1] === "-B" && domain === "local.") {
          return "Add 2 3 local. _openclaw-gw._tcp. Broken Gateway\n";
        }

        if (argv[0] === "dns-sd" && argv[1] === "-L") {
          return `Broken Gateway._openclaw-gw._tcp. can be reached at broken.local:18789abc\n${txt}\n`;
        }

        throw new Error(`unexpected argv: ${argv.join(" ")}`);
      });

      const beacon = getOnlyBeacon(await discoverGatewayBeacons({ timeoutMs: 800 }));
      expect(beacon).toMatchObject({
        host: "broken.local",
        port: undefined,
        gatewayPort: undefined,
        sshPort: undefined,
        gatewayTls: true,
        gatewayTlsFingerprintSha256: "synthetic",
        role: "gateway",
        transport: "gateway",
      });
      expect(resolveGatewayDiscoveryEndpoint(beacon)).toBeNull();
    },
  );

  it.each([
    ["defaults", undefined, 5000, [700, 250, 350], [1, 1]],
    ["shorter", 100, 5000, [100, 101, 102], [1, 1]],
    ["longer", 2000, 5000, [2000, 2001, 2002], [3, 3]],
    ["outer limit", 2000, 450, [450, 450, 450], [1, 1]],
  ] as const)(
    "uses %s budgets for wide-area fallback when split DNS is unavailable",
    async (_, base, remaining, expected, digSeconds) => {
      vi.spyOn(performance, "now").mockReturnValue(50);
      vi.spyOn(Date, "now").mockReturnValue(0);
      const config = {
        timeouts:
          base === undefined
            ? undefined
            : {
                "infra.bonjour-discovery.tailscale-status": base,
                "infra.bonjour-discovery.dns-ptr": base + 1,
                "infra.bonjour-discovery.dns-record": base + 2,
              },
      };
      const zone = WIDE_AREA_DOMAIN.replace(/\.$/, "");
      const serviceBase = `_openclaw-gw._tcp.${zone}`;
      const studioService = `studio-gateway.${serviceBase}`;

      const dig = (seconds: number) => `dig +short +time=${seconds} +tries=1 @100.123.224.76`;
      const run = mockCommands("darwin", {
        "dns-sd -B _openclaw-gw._tcp local.": "",
        [`dns-sd -B _openclaw-gw._tcp ${WIDE_AREA_DOMAIN}`]: "",
        "tailscale status --json": JSON.stringify({
          Self: { TailscaleIPs: ["100.69.232.64"] },
          Peer: { "peer-1": { TailscaleIPs: ["100.123.224.76"] } },
        }),
        [`${dig(digSeconds[0])} ${serviceBase} PTR`]: `${studioService}.\n`,
        [`${dig(digSeconds[1])} ${studioService} SRV`]: `0 0 18789 studio.${zone}.\n`,
        [`${dig(digSeconds[1])} ${studioService} TXT`]:
          '"displayName=Studio" "gatewayPort=18789" "transport=gateway" "sshPort=22" "tailnetDns=peters-mac-studio-1.sheep-coho.ts.net" "cliPath=/opt/homebrew/bin/openclaw" ',
      });

      const beacons = await discoverGatewayBeacons({
        timeoutMs: 6000,
        deadlineMs: 50 + remaining,
        config,
        wideAreaDomain: WIDE_AREA_DOMAIN,
      });

      const waits = run.mock.calls
        .filter(([argv]) => argv[0] !== "dns-sd")
        .map(([, opts]) => (typeof opts === "number" ? opts : opts.timeoutMs));
      expect(waits).toEqual([expected[0], expected[1], expected[1], expected[2], expected[2]]);
      const beacon = getOnlyBeacon(beacons);
      expect(beacon).toMatchObject({
        domain: WIDE_AREA_DOMAIN,
        instanceName: "studio-gateway",
        displayName: "Studio",
        host: `studio.${zone}`,
        port: 18789,
        gatewayPort: 18789,
        sshPort: 22,
        tailnetDns: "peters-mac-studio-1.sheep-coho.ts.net",
        cliPath: "/opt/homebrew/bin/openclaw",
      });
    },
  );
});
