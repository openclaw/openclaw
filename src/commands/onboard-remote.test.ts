import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWizardPrompter as createPrompter } from "../../test/helpers/auth-wizard.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveGatewaySshRemotePort } from "../gateway/connection-details.js";
import type { GatewayBonjourBeacon } from "../infra/bonjour-discovery.js";
import { captureEnv } from "../test-utils/env.js";
import type { WizardPrompter, WizardSelectParams } from "../wizard/prompts.js";
import { promptRemoteGatewayConfig } from "./onboard-remote.js";

const discoverGatewayBeacons = vi.hoisted(() => vi.fn<() => Promise<GatewayBonjourBeacon[]>>());
const resolveWideAreaDiscoveryDomain = vi.hoisted(() => vi.fn(() => undefined));
const detectBinary = vi.hoisted(() => vi.fn<(name: string) => Promise<boolean>>());
const savedUrl = "wss://gateway.example/rpc";
const replacementUrl = "wss://other.example/rpc";
const remoteUrl = "wss://remote.example.com:18789";
const INSECURE_WS_URL_MESSAGE =
  "Use wss:// for remote hosts, or ws://127.0.0.1/localhost via SSH tunnel. " +
  "Break-glass: OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1 for trusted private networks.";

vi.mock("../infra/bonjour-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/bonjour-discovery.js")>()),
  discoverGatewayBeacons,
}));

vi.mock("../infra/widearea-dns.js", () => ({
  resolveWideAreaDiscoveryDomain,
}));

vi.mock("./onboard-helpers.js", () => ({
  detectBinary,
}));

function remoteConfig(
  remote: NonNullable<NonNullable<OpenClawConfig["gateway"]>["remote"]>,
): OpenClawConfig {
  return { gateway: { remote } };
}

function createSelectPrompter(...responses: string[]): WizardPrompter["select"] {
  return vi.fn(async <T>({ options }: WizardSelectParams<T>) => {
    const response = responses.shift();
    const choice =
      response === undefined ? options[0] : options.find(({ value }) => value === response);
    if (!choice) {
      throw new Error(`Unexpected remote setup choices for ${response}`);
    }
    return choice.value;
  }) as WizardPrompter["select"];
}

function createGatewayDiscoveryBeacon(
  overrides: Partial<GatewayBonjourBeacon> = {},
): GatewayBonjourBeacon {
  return {
    instanceName: "gateway",
    displayName: "Gateway",
    host: "gateway.tailnet.ts.net",
    port: 18789,
    gatewayTlsFingerprintSha256: "sha256:abc123",
    ...overrides,
  };
}

function urlText(
  answer: string | ((params: Parameters<WizardPrompter["text"]>[0]) => string),
  secret = "",
): WizardPrompter["text"] {
  return vi.fn(async (params) =>
    params.sensitive ? secret : typeof answer === "string" ? answer : answer(params),
  );
}

describe("promptRemoteGatewayConfig", () => {
  const envSnapshot = captureEnv(["OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "OPENCLAW_GATEWAY_TOKEN"]);

  async function runRemotePrompt(params: {
    cfg?: OpenClawConfig;
    beacons?: GatewayBonjourBeacon[];
    connection?: "direct" | "ssh";
    text: WizardPrompter["text"];
    confirm?: boolean;
    overrides?: Partial<WizardPrompter>;
    options?: Parameters<typeof promptRemoteGatewayConfig>[2];
  }) {
    if (params.beacons) {
      detectBinary.mockResolvedValue(true);
      discoverGatewayBeacons.mockResolvedValue(params.beacons);
    }
    const cfg = params.cfg ?? {};
    const prompter = createPrompter({
      confirm: vi.fn(async () => params.confirm ?? true),
      select: params.beacons
        ? createSelectPrompter("0", params.connection ?? "direct")
        : createSelectPrompter(),
      text: params.text,
      ...params.overrides,
    });
    const next = await promptRemoteGatewayConfig(cfg, prompter, params.options);
    return { next, prompter };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    envSnapshot.restore();
    delete process.env.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS;
    detectBinary.mockResolvedValue(false);
    discoverGatewayBeacons.mockResolvedValue([]);
    resolveWideAreaDiscoveryDomain.mockReturnValue(undefined);
  });

  afterEach(() => {
    envSnapshot.restore();
  });

  it.each([
    ["ws://127.0.0.1:80", "ws://127.0.0.1", 80],
    ["ws://127.0.0.1", "ws://127.0.0.1:80", 18789],
  ] as const)(
    "preserves the SSH destination when editing %s to %s",
    async (originalUrl, url, port) => {
      const { next } = await runRemotePrompt({
        cfg: {
          gateway: {
            port: 18789,
            remote: {
              url: originalUrl,
              transport: "ssh",
              sshTarget: "operator@gateway.example",
              token: "existing-token",
            },
          },
        },
        text: urlText(url),
      });

      expect(next.gateway?.remote).toMatchObject({
        url,
        sshTarget: "operator@gateway.example",
        token: "existing-token",
      });
      expect(resolveGatewaySshRemotePort(next)).toBe(port);
    },
  );

  it.each([
    ["equivalent trailing slash", "wss://GATEWAY.example:443/rpc/", true, true],
    ["changed path", "wss://gateway.example/other", false, false],
    ["changed query", "wss://gateway.example/rpc?account=work", false, true],
    ["seeded replacement", replacementUrl, false, false, replacementUrl],
    ["seed edited back", savedUrl, true, true, replacementUrl],
    ["seed without original", replacementUrl, false, false, replacementUrl, true],
  ] as const)(
    "scopes saved remote settings for %s",
    async (_name, url, keepSettings, keepEdgeAuth, seededUrl?: string, noOriginalUrl?: boolean) => {
      const remote = {
        url: noOriginalUrl ? undefined : ` ${savedUrl} `,
        transport: "direct" as const,
        remotePort: 19443,
        token: "existing-token",
        password: "existing-password",
        edgeAuth: { "X-Edge-Auth": "test-secret" },
        tlsFingerprint: "ab".repeat(32),
        sshTarget: "operator@gateway.example",
        sshIdentity: "/tmp/test-identity",
        sshHostKeyPolicy: "strict" as const,
      };
      const cfg: OpenClawConfig = {
        gateway: { mode: "remote", remote: { ...remote, url: seededUrl ?? remote.url } },
      };
      detectBinary.mockResolvedValue(true);
      const prompter = createPrompter({
        confirm: vi.fn(async ({ initialValue }) => initialValue === false),
        select: createSelectPrompter(),
        text: urlText(url, "entered-secret"),
      });

      const next = await promptRemoteGatewayConfig(cfg, prompter, {
        secretInputMode: "plaintext",
        ...(seededUrl ? { remoteOriginUrl: remote.url } : {}),
      });

      expect(next.gateway?.remote).toEqual({
        ...(keepSettings ? remote : {}),
        url: url.trim(),
        edgeAuth: keepEdgeAuth ? remote.edgeAuth : undefined,
        token: "entered-secret",
        password: undefined,
      });
      expect(cfg.gateway?.remote).toEqual({ ...remote, url: seededUrl ?? remote.url });
      expect(discoverGatewayBeacons).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["gateway.tailnet.ts.net", "wss://gateway.tailnet.ts.net:18789"],
    ["192.0.2.1", "wss://192.0.2.1:18789"],
    ["2001:db8::1", "wss://[2001:db8::1]:18789"],
  ])("pins a trusted discovery endpoint at %s with a previously saved URL", async (host, url) => {
    const { next } = await runRemotePrompt({
      beacons: [createGatewayDiscoveryBeacon({ host })],
      cfg: remoteConfig({
        url,
        transport: "ssh",
        sshTarget: "operator@old.example",
        tlsFingerprint: "sha256:old-pin",
      }),
      text: urlText((params) => String(params.initialValue), "token-123"),
    });

    expect(next.gateway).toMatchObject({
      mode: "remote",
      remote: { url, transport: "direct", token: "token-123", tlsFingerprint: "sha256:abc123" },
    });
  });

  it.each([
    { host: "gateway.tailnet.ts.net", port: 18789, url: "ws://127.0.0.1:18789" },
    { host: "gateway.tailnet.ts.net", port: 29443, sshPort: 2222, url: "ws://127.0.0.1:18789/" },
    { host: "2001:db8::1", port: 18789, sshPort: 2222, url: "ws://127.0.0.1:18789" },
  ])(
    "uses discovered host $host, Gateway port $port and SSH port $sshPort without retaining an old route",
    async ({ host, port, sshPort, url }) => {
      const { next, prompter } = await runRemotePrompt({
        beacons: [createGatewayDiscoveryBeacon({ host, port, gatewayPort: 41111, sshPort })],
        connection: "ssh",
        cfg: remoteConfig({
          url: "ws://127.0.0.1:18789",
          transport: "ssh",
          sshTarget: "operator@old.example",
          sshIdentity: "/tmp/old-identity",
          sshHostKeyPolicy: "openssh",
          remotePort: 19443,
          token: "old-tunnel-secret",
        }),
        text: urlText(() => url),
      });

      expect(next.gateway?.remote).toEqual({ url });
      expect(prompter.note).toHaveBeenCalledWith(
        expect.stringContaining(
          `ssh -N -L 18789:127.0.0.1:${port} <user>@${host}${sshPort ? ` -p ${sshPort}` : ""}`,
        ),
        "SSH tunnel",
      );
    },
  );

  it("falls back to manual URL entry when discovery trust is declined", async () => {
    const manualUrl = "wss://manual.example.com:18789";
    const text = urlText((params) => {
      expect(params.initialValue).toBe("ws://127.0.0.1:18789");
      return manualUrl;
    });
    const confirm = vi
      .fn<WizardPrompter["confirm"]>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const { next } = await runRemotePrompt({
      beacons: [
        createGatewayDiscoveryBeacon({
          host: "evil.example",
          port: 443,
          gatewayTlsFingerprintSha256: "sha256:attacker",
        }),
      ],
      text,
      overrides: { confirm },
    });
    expect(next.gateway).toMatchObject({ mode: "remote", remote: { url: manualUrl } });
    expect(next.gateway?.remote?.tlsFingerprint).toBeUndefined();
    expect(confirm.mock.calls.map(([params]) => params.initialValue)).toEqual([true, false, false]);
  });

  it.each([undefined, "sha256:existing-pin"])(
    "trusts discovery without an advertised fingerprint and retains existing pin %s",
    async (tlsFingerprint) => {
      const { next } = await runRemotePrompt({
        beacons: [
          createGatewayDiscoveryBeacon({
            host: "gw.example",
            gatewayTlsFingerprintSha256: undefined,
          }),
        ],
        cfg: remoteConfig({ url: "wss://gw.example:18789", tlsFingerprint }),
        text: urlText((params) => String(params.initialValue)),
      });

      expect(next.gateway?.remote).toMatchObject({ url: "wss://gw.example:18789", tlsFingerprint });
    },
  );

  it.each([undefined, "wss://other.example:443"])(
    "scopes discovery and saved pins after URL edits with previous URL %s",
    async (previousUrl) => {
      const { next } = await runRemotePrompt({
        beacons: [createGatewayDiscoveryBeacon()],
        cfg: remoteConfig({ url: previousUrl, tlsFingerprint: "sha256:old-pin" }),
        text: urlText("wss://other.example:443"),
      });

      expect(next.gateway?.remote?.url).toBe("wss://other.example:443");
      expect(next.gateway?.remote?.tlsFingerprint).toBe(
        previousUrl === "wss://other.example:443" ? "sha256:old-pin" : undefined,
      );
    },
  );

  it("does not route from TXT-only discovery metadata", async () => {
    detectBinary.mockResolvedValue(true);
    discoverGatewayBeacons.mockResolvedValue([
      {
        instanceName: "gateway",
        displayName: "Office\nGateway",
        lanHost: "attacker.example.com",
        tailnetDns: "attacker.tailnet.ts.net",
        gatewayPort: 19443,
        sshPort: 2222,
      },
    ]);

    const select = createSelectPrompter("0");
    const text = urlText((params) => {
      expect(params.initialValue).toBe("ws://127.0.0.1:18789");
      return String(params.initialValue);
    });
    const { next } = await runRemotePrompt({ text, overrides: { select } });

    expect(next.gateway?.remote?.url).toBe("ws://127.0.0.1:18789");
    expect(discoverGatewayBeacons).toHaveBeenCalledOnce();
    expect(vi.mocked(select).mock.calls[0]?.[0].options[0]?.label).toBe(
      "Office\\nGateway (host unknown)",
    );
    expect(
      vi
        .mocked(select)
        .mock.calls.some(([{ options }]) =>
          options.some(({ value }) => value === "direct" || value === "ssh"),
        ),
    ).toBe(false);
  });

  it.each([
    [undefined, remoteUrl],
    ["1", "ws://openclaw-gateway.ai:18789"],
  ] as const)("validates remote WebSocket URLs with private-DNS opt-in %s", async (optIn, url) => {
    if (optIn) {
      process.env.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS = optIn;
    }
    const { next } = await runRemotePrompt({
      text: urlText((params) => {
        expect(params.validate?.("ws://203.0.113.10:18789")).toBe(INSECURE_WS_URL_MESSAGE);
        expect(params.validate?.("ws://10.0.0.8:18789")).toBeUndefined();
        expect(params.validate?.("ws://127.0.0.1:18789")).toBeUndefined();
        expect(params.validate?.(url)).toBeUndefined();
        return url;
      }),
    });
    expect(next.gateway).toMatchObject({ mode: "remote", remote: { url, token: undefined } });
  });

  it("allows explicit no-auth confirmation even when reference storage is selected", async () => {
    const { next, prompter } = await runRemotePrompt({
      cfg: remoteConfig({ url: remoteUrl, password: "saved-password" }),
      text: vi.fn(async () => remoteUrl),
      options: { secretInputMode: "ref" },
    });
    expect(next.gateway?.remote).toMatchObject({ token: undefined, password: undefined });
    expect(prompter.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ initialValue: false }),
    );
    expect(prompter.select).not.toHaveBeenCalled();
  });

  it("supports storing remote auth as an external env secret ref", async () => {
    process.env.OPENCLAW_GATEWAY_TOKEN = "remote-token-value";
    const text = vi
      .fn<WizardPrompter["text"]>()
      .mockResolvedValueOnce(remoteUrl)
      .mockResolvedValueOnce("OPENCLAW_GATEWAY_TOKEN");
    const select = createSelectPrompter("ref", "env");

    const { next } = await runRemotePrompt({ text, confirm: false, overrides: { select } });
    expect(next.gateway?.mode).toBe("remote");
    expect(next.gateway?.remote?.url).toBe(remoteUrl);
    expect(next.gateway?.remote?.token).toEqual({
      source: "env",
      provider: "default",
      id: "OPENCLAW_GATEWAY_TOKEN",
    });
  });

  it.each([remoteUrl, "wss://REMOTE.example.com:18789/"])(
    "keeps an existing password after blank input at %s",
    async (url) => {
      const text = urlText(url);
      const { next, prompter } = await runRemotePrompt({
        cfg: remoteConfig({ url: remoteUrl, password: "existing-password" }),
        text,
      });

      expect(next.gateway?.remote).toMatchObject({
        token: "existing-password",
        password: undefined,
      });
      expect(prompter.confirm).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ initialValue: true }),
      );
      expect(text).toHaveBeenCalledWith(expect.objectContaining({ sensitive: true }));
    },
  );

  it("requires explicit no-auth confirmation after declining to keep an existing credential", async () => {
    const remote = { url: remoteUrl, token: "old-secret" };
    const confirm = vi.fn<WizardPrompter["confirm"]>(async ({ initialValue }) => !initialValue);
    const { next } = await runRemotePrompt({
      cfg: remoteConfig(remote),
      text: urlText(remote.url),
      overrides: { confirm },
    });
    expect(next.gateway?.remote).toMatchObject({ token: undefined, password: undefined });
    expect(confirm.mock.calls.map(([params]) => params.initialValue)).toEqual([true, false]);
  });

  it("asks for the secret again when the operator declines to continue without one", async () => {
    const text = vi
      .fn<WizardPrompter["text"]>()
      .mockResolvedValueOnce(remoteUrl)
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("replacement-secret");
    const { next, prompter } = await runRemotePrompt({
      text,
      confirm: false,
    });

    expect(next.gateway?.remote?.token).toBe("replacement-secret");
    expect(prompter.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ initialValue: false }),
    );
    expect(text.mock.calls.map(([params]) => params.sensitive)).toEqual([undefined, true, true]);
  });
});
