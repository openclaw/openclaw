import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDeviceAuthToken,
  loadDeviceAuthToken,
  storeDeviceAuthToken as seedDeviceAuthToken,
  loadDeviceAuthToken as readDeviceAuthTokenForTest,
} from "../infra/device-auth-store.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { revokeDeviceToken, rotateDeviceToken } from "../infra/device-pairing-tokens.js";
import type { DeviceAuthTokenSummary } from "../infra/device-pairing-tokens.js";
import {
  requestDevicePairing,
  type DevicePairingPendingRequest,
  type PairedDevice,
} from "../infra/device-pairing.js";
import {
  detectLegacyDeviceAuth,
  migrateLegacyDeviceAuth,
} from "../infra/state-migrations.device-auth.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { expectText } from "../test-utils/text-assertions.js";

const callGatewayMock = vi.hoisted(() => vi.fn());

// mock-isolation: exercise pairing diagnostics without opening Gateway connections.
vi.mock("../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGatewayMock(...args),
}));

const legacyDeviceAuthContents = JSON.stringify({
  version: 1,
  deviceId: "synthetic-device",
  tokens: {
    operator: {
      token: "synthetic-legacy-token",
      role: "operator",
      scopes: ["operator.read"],
      updatedAtMs: 10,
    },
  },
});

function pendingDevice(overrides: Partial<DevicePairingPendingRequest> = {}) {
  return {
    requestId: "req-gateway-1",
    deviceId: "device-gateway-1",
    publicKey: "pubkey",
    role: "operator",
    roles: ["operator"],
    scopes: ["operator.admin"],
    clientId: "control-ui",
    clientMode: "webchat",
    displayName: "Dashboard",
    ts: 1,
    isRepair: false,
    ...overrides,
  };
}

type GatewayPairedDevice = Omit<PairedDevice, "tokens"> & { tokens: DeviceAuthTokenSummary[] };
function pairedDevice(overrides: Partial<GatewayPairedDevice> = {}) {
  return {
    deviceId: "paired-device",
    publicKey: "paired-public-key",
    roles: ["operator"],
    scopes: ["operator.read"],
    tokens: [],
    createdAtMs: 1,
    approvedAtMs: 1,
    ...overrides,
  };
}

describe("collectDevicePairingHealthFindings", () => {
  const unreadablePath = path.join(os.homedir(), ".openclaw", "client", "credentials.sqlite");
  let collectDevicePairingHealthFindings: typeof import("./doctor-device-pairing.js").collectDevicePairingHealthFindings;
  const collect = (mode: "local" | "remote", healthOk = false) =>
    collectDevicePairingHealthFindings({ cfg: { gateway: { mode } }, healthOk });
  const withState = (run: Parameters<typeof withOpenClawTestState>[1]) =>
    withOpenClawTestState(
      { prefix: "openclaw-doctor-device-pairing-", env: { OPENCLAW_TEST_FAST: "1" } },
      run,
    );

  const profileOwner = async () => {
    const stateDir = await fs.realpath(process.env.OPENCLAW_STATE_DIR!);
    return `local:${createHash("sha256").update(stateDir).digest("hex")}`;
  };
  const nativeRole = (gateway: string, role: string) =>
    `v2.${Buffer.from(gateway).toString("base64url")}.${Buffer.from(role).toString("base64url")}`;

  async function withApprovedOperatorPairing(
    run: (context: {
      identity: ReturnType<typeof loadOrCreateDeviceIdentity>;
      publicKey: string;
    }) => Promise<void>,
  ): Promise<void> {
    await withTempDir("openclaw-doctor-device-pairing-", async (stateDir) => {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_TEST_FAST: "1" }, async () => {
        const identity = loadOrCreateDeviceIdentity();
        const publicKey = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);
        const initial = await requestDevicePairing({
          deviceId: identity.deviceId,
          publicKey,
          role: "operator",
          scopes: ["operator.read"],
          clientId: "control-ui",
          clientMode: "webchat",
          displayName: "Dashboard",
        });
        await approveDevicePairing(initial.request.requestId, { callerScopes: ["operator.read"] });
        try {
          await run({ identity, publicKey });
        } finally {
          await closeOpenClawStateDatabaseByPathAsync(
            path.join(stateDir, "state", "openclaw.sqlite"),
          );
        }
      });
    });
  }

  beforeAll(async () => {
    vi.resetModules();
    ({ collectDevicePairingHealthFindings } = await import("./doctor-device-pairing.js"));
  });

  beforeEach(() => {
    callGatewayMock.mockReset();
  });

  it("warns about pending scope upgrades from local pairing state when the gateway is down", async () => {
    await withApprovedOperatorPairing(async ({ identity, publicKey }) => {
      const pending = await requestDevicePairing({
        deviceId: identity.deviceId,
        publicKey,
        role: "operator",
        scopes: ["operator.admin"],
      });

      const findings = await collect("local");
      expect(findings).toEqual([
        expect.objectContaining({
          severity: "warning",
          path: "devices.pending",
          target: identity.deviceId + ":" + pending.request.requestId,
          category: "recommended",
          requirement: "scope-upgrade",
          message: expect.stringContaining("Pending scope upgrade"),
          fixHint: expect.stringContaining("openclaw devices approve"),
        }),
      ]);
      expect(findings[0]?.message).toContain("operator.admin");
      expect(callGatewayMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    {
      file: "nodes/paired.json",
      mode: "local",
      findingPath: "devices.legacy-store",
      requirement: "pairing-store-legacy-file",
    },
    {
      file: "identity/device-auth.json",
      mode: "remote",
      findingPath: "identity.device-auth",
      requirement: "device-auth-store-legacy-file",
    },
  ] as const)(
    "warns about unimported $file in $mode mode without changing it",
    async (testCase) => {
      await withState(async (state) => {
        const content =
          testCase.requirement === "pairing-store-legacy-file"
            ? "{not-json}"
            : legacyDeviceAuthContents;
        const sourcePath = await state.writeText(testCase.file, content);
        const findings = await collect(testCase.mode);
        expect.soft(findings).toEqual([
          expect.objectContaining({
            severity: "warning",
            path: testCase.findingPath,
            category: "fix-now",
            requirement: testCase.requirement,
            message: expect.stringContaining(
              testCase.requirement === "pairing-store-legacy-file"
                ? "has not been imported"
                : "is still present",
            ),
            fixHint: expect.stringContaining("openclaw doctor --fix"),
          }),
        ]);
        expect(findings[0]?.message).toContain(path.basename(sourcePath));
        expect(findings[0]?.message).not.toContain("synthetic-legacy-token");
        expect(await fs.readFile(sourcePath, "utf8")).toBe(content);
        await expect(fs.stat(state.statePath("state", "openclaw.sqlite"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
    },
  );

  it("retains imported device-auth JSON without reimporting a removed token", async () => {
    await withState(async (state) => {
      const expectedToken = "synthetic-legacy-token";
      const sourcePath = await state.writeText(
        "identity/device-auth.json",
        legacyDeviceAuthContents,
      );
      const auth = { env: state.env, deviceId: "synthetic-device", role: "operator" };
      const readToken = async () => (await readDeviceAuthTokenForTest(auth))?.token;
      const migrate = () =>
        migrateLegacyDeviceAuth({
          detected: detectLegacyDeviceAuth({
            stateDir: state.stateDir,
            doctorOnlyStateMigrations: true,
          }),
          stateDir: state.stateDir,
          env: state.env,
        });
      expect((await migrate()).warnings).toEqual([]);
      expect(await readToken()).toBe(expectedToken);
      await expect(loadDeviceAuthToken(auth)).resolves.toMatchObject({ token: expectedToken });
      const findings = await collect("remote");
      expect(findings).toEqual([]);
      expect(await fs.readFile(sourcePath, "utf8")).toBe(legacyDeviceAuthContents);
      expect(await readToken()).toBe(expectedToken);
      expect(await clearDeviceAuthToken(auth)).toBe(true);
      expect((await migrate()).changes).toEqual([]);
      expect(await readToken()).toBeUndefined();
      expect(await fs.readFile(sourcePath, "utf8")).toBe(legacyDeviceAuthContents);
    });
  });

  it("warns when the local cached device token predates the gateway rotation", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      const now = vi.spyOn(Date, "now").mockReturnValueOnce(1);
      const stored = seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "operator",
        token: "stale-local-token",
        scopes: ["operator.read"],
      });
      now.mockRestore();
      await stored;

      const rotated = await rotateDeviceToken({
        deviceId: identity.deviceId,
        role: "operator",
      });
      expect(rotated.ok).toBe(true);

      const findings = await collect("local");

      expect(findings).toHaveLength(1);
      const message = findings.map((finding) => finding.message).join("\n");
      expectText(message, ["stale device-token pattern", "openclaw devices rotate"]);
    });
  });

  it.each([
    {
      name: "device identity",
      profile: "default",
      stub: async () =>
        vi
          .spyOn(
            await import("../infra/device-identity-async.js"),
            "loadDeviceIdentityIfPresentAsync",
          )
          .mockRejectedValueOnce(new Error("synthetic identity failure")),
      message: "Could not read the local device identity",
    },
    {
      name: "token inventory",
      profile: "work",
      stub: async () =>
        vi
          .spyOn(await import("../infra/device-auth-store.js"), "loadDeviceAuthTokens")
          .mockRejectedValueOnce(
            new Error(`EACCES: permission denied, realpath '${unreadablePath}'`),
          ),
      message: `Could not read the local device auth token inventory, so local device token scopes were not checked: EACCES: permission denied, realpath '${path.join("~", ".openclaw", "client", "credentials.sqlite")}'`,
    },
  ] as const)(
    "reports an unreadable local $name instead of a clean device check",
    async ({ stub, message, profile }) => {
      await withApprovedOperatorPairing(async () => {
        await withEnvAsync({ OPENCLAW_PROFILE: profile }, async () => {
          using rejected = await stub();

          const findings = await collect("local");
          expect(findings).toEqual([
            expect.objectContaining({
              severity: "warning",
              category: "fix-now",
              path: "identity.device-auth",
              requirement: "local-device-auth-unreadable",
              message: expect.stringContaining(message),
              fixHint: `Keep the client credential store and correct the reported access or corruption error, then rerun openclaw --profile ${profile} doctor and inspect the device with openclaw --profile ${profile} devices list.`,
            }),
          ]);
          expect(findings[0]?.message).not.toContain(unreadablePath);
          expect(rejected).toHaveBeenCalledOnce();
        });
      });
    },
  );

  it.each([
    { role: "node", tokenScopes: ["operator.read"], recoveryOption: " --no-scopes" },
    { role: "operator", tokenScopes: ["operator.admin"], recoveryOption: "" },
  ])(
    "recommends explicit scope recovery only for legacy node tokens: $role",
    async ({ role, tokenScopes, recoveryOption }) => {
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({ roles: [role], tokens: [{ role, scopes: tokenScopes, createdAtMs: 1 }] }),
        ],
      });

      const findings = await collect("remote", true);

      expect(findings).toContainEqual(
        expect.objectContaining({
          requirement: "token-outside-approved-scope",
          fixHint: `Rotate it with openclaw devices rotate --device paired-device --role ${role}${recoveryOption}.`,
        }),
      );
    },
  );

  it("does not suggest rotating local auth for a role that is no longer approved", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "node",
        token: "stale-node-token",
        scopes: [],
      });

      const findings = await collect("local");

      expect(findings).toHaveLength(1);
      const message = findings.map((finding) => finding.message).join("\n");
      expect(message).toContain("Local cached node device auth");
      expect(message).toContain("role is no longer approved");
      expect(message).toContain("remove the stale cached node auth entry");
      expect(message).not.toContain("--role node");
    });
  });

  it("matches v2 device auth owned by the selected profile by its decoded role", async () => {
    await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
      const role = nativeRole(await profileOwner(), "operator");
      const seed = (scopes: string[]) =>
        seedDeviceAuthToken({ deviceId, role, token: "local-gateway-token", scopes });
      await seed(["operator.read"]);
      expect(await collect("local")).toEqual([]);

      await seed(["operator.write"]);
      const findings = await collect("local");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        requirement: "local-scopes-mismatch",
        target: `${deviceId}:operator`,
        fixHint: `Rotate with openclaw devices rotate --device ${deviceId} --role operator, then reconnect the OpenClaw Mac app to this Gateway with shared gateway auth.`,
      });
    });
  });

  it("matches v2 device auth owned by the default profile", async () => {
    await withState(async () => {
      await withEnvAsync({ OPENCLAW_STATE_DIR: undefined }, async () => {
        const { deviceId } = loadOrCreateDeviceIdentity();
        await seedDeviceAuthToken({
          deviceId,
          role: nativeRole("local", "operator"),
          token: "local-gateway-token",
          scopes: ["operator.write"],
        });
        callGatewayMock.mockResolvedValue({
          pending: [],
          paired: [
            pairedDevice({
              deviceId,
              tokens: [{ role: "operator", scopes: ["operator.read"], createdAtMs: 1 }],
            }),
          ],
        });
        expect((await collect("local", true)).map(({ requirement }) => requirement)).toEqual([
          "local-scopes-mismatch",
        ]);
      });
    });
  });

  it("tells the Mac app to reconnect when its v2 token predates a rotation", async () => {
    await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
      const role = nativeRole(await profileOwner(), "operator");
      const now = vi.spyOn(Date, "now").mockReturnValueOnce(1);
      const stored = seedDeviceAuthToken({
        deviceId,
        role,
        token: "stale-local-token",
        scopes: ["operator.read"],
      });
      now.mockRestore();
      await stored;
      expect((await rotateDeviceToken({ deviceId, role: "operator" })).ok).toBe(true);

      const findings = await collect("local");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        requirement: "local-token-stale",
        fixHint: expect.stringContaining("Reconnect the OpenClaw Mac app"),
      });
      expect(findings[0]?.message).not.toContain("devices rotate");
    });
  });

  it.each([1, Number.MAX_SAFE_INTEGER])(
    "keeps only the no-scopes repair for a legacy v2 node token issued at %d",
    async (createdAtMs) => {
      await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
        await seedDeviceAuthToken({
          deviceId,
          role: nativeRole(await profileOwner(), "node"),
          token: "legacy-node-token",
          scopes: [],
        });
        callGatewayMock.mockResolvedValue({
          pending: [],
          paired: [
            pairedDevice({
              deviceId,
              roles: ["node"],
              tokens: [{ role: "node", scopes: ["operator.read"], createdAtMs }],
            }),
          ],
        });

        const findings = await collect("local", true);
        expect(findings.map(({ requirement }) => requirement)).toEqual([
          "token-outside-approved-scope",
        ]);
        expect(findings[0]?.fixHint).toContain("--role node --no-scopes");
      });
    },
  );

  it("reports an unapproved local gateway v2 role by its decoded name", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: nativeRole(await profileOwner(), "node"),
        token: "stale-node-token",
        scopes: [],
      });

      const findings = await collect("local");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        requirement: "local-role-no-longer-approved",
        target: `${identity.deviceId}:node`,
      });
      expect(findings[0]?.message).toContain("Local cached node device auth");
    });
  });

  it.each([
    { name: "another Gateway", mode: "local" as const, gateway: "wss://other.example" },
    { name: "the default profile", mode: "local" as const, gateway: "local" },
    { name: "a relocated profile", mode: "local" as const, gateway: "local:0123abcd" },
    { name: "this profile in remote mode", mode: "remote" as const },
    { name: "this profile with a Gateway URL override", mode: "local" as const, override: true },
  ])("does not compare v2 device auth owned by $name", async ({ mode, gateway, override }) => {
    await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
      await seedDeviceAuthToken({
        deviceId,
        role: nativeRole(gateway ?? (await profileOwner()), "node"),
        token: "other-gateway-token",
        scopes: [],
      });
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({
            deviceId,
            tokens: [{ role: "operator", scopes: ["operator.read"], createdAtMs: 1 }],
          }),
        ],
      });

      await withEnvAsync(
        { OPENCLAW_GATEWAY_URL: override ? "wss://other.example" : undefined },
        async () => expect(await collect(mode, true)).toEqual([]),
      );
    });
  });

  it.each([
    { cached: ["operator.read"], gateway: ["operator.admin"], findings: ["local-scopes-mismatch"] },
    { cached: ["operator.admin"], gateway: ["operator.read"], findings: ["local-scopes-mismatch"] },
    {
      cached: ["operator.admin"],
      gateway: ["operator.admin", "operator.approvals"],
      findings: [],
    },
  ])("compares cached scopes $cached with $gateway by access", async (testCase) => {
    await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
      await seedDeviceAuthToken({
        deviceId,
        role: "operator",
        token: "synthetic-token",
        scopes: testCase.cached,
      });
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({
            deviceId,
            scopes: testCase.gateway,
            tokens: [{ role: "operator", scopes: testCase.gateway, createdAtMs: 1 }],
          }),
        ],
      });

      const findings = await collect("remote", true);
      expect(findings.map(({ requirement }) => requirement)).toEqual(testCase.findings);
    });
  });

  it("sanitizes device labels in findings", async () => {
    callGatewayMock.mockResolvedValue({
      pending: [
        pendingDevice({
          clientId: "control-ui\tclient",
          displayName: "\u001b[2Kbad\nname",
        }),
      ],
      paired: [],
    });

    const findings = await collect("remote", true);

    const message = findings.map((finding) => finding.message).join("\n");
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({ method: "device.pair.list", sharedStateMode: "read-only" }),
    );
    expect(findings).toHaveLength(1);
    expectText(message, ["req-gateway-1", "bad\\nname"], ["\u001b", "control-ui\tclient"]);
  });

  it.each([
    [undefined, "openclaw"],
    ["work", "openclaw --profile work"],
    ["default", "openclaw --profile default"],
  ])("quotes device recovery arguments on the selected profile (%s)", async (profile, cli) => {
    await withEnvAsync({ OPENCLAW_PROFILE: profile }, async () => {
      callGatewayMock.mockResolvedValue({
        pending: [
          pendingDevice({
            deviceId: "device; echo pwn",
            requestId: "request with spaces",
            publicKey: "pending-pubkey",
            scopes: ["operator.read"],
            isRepair: true,
          }),
        ],
        paired: [
          pairedDevice({
            deviceId: "device; echo pwn",
            publicKey: "paired-pubkey",
            role: "operator; touch /tmp/pwn",
            roles: ["operator", "operator; touch /tmp/pwn"],
            scopes: [],
            approvedScopes: [],
          }),
        ],
      });

      const findings = await collect("remote", true);

      const message = findings.map((finding) => finding.message).join("\n");
      expect(message).toContain(`${cli} devices remove 'device; echo pwn'`);
      expect(message).toContain(
        `${cli} devices rotate --device 'device; echo pwn' --role 'operator; touch /tmp/pwn'`,
      );
      expect(findings).toContainEqual(
        expect.objectContaining({
          requirement: "public-key-repair",
          fixHint: expect.stringContaining(`${cli} devices approve 'request with spaces'`),
        }),
      );
      expect(findings).toContainEqual(
        expect.objectContaining({
          requirement: "missing-operator-scope-baseline",
          fixHint: `Run ${cli} devices list to inspect the device, reconnect it to request the intended scopes, then approve only the scopes you recognize.`,
        }),
      );
    });
  });

  it("does not duplicate missing-token warnings when local cache exists for an approved role", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "operator",
        token: "stale-local-token",
        scopes: ["operator.read"],
      });
      await revokeDeviceToken({
        deviceId: identity.deviceId,
        role: "operator",
      });

      const findings = await collect("local");

      const message = findings.map((finding) => finding.message).join("\n");
      expect(message).toContain("has no active operator device token");
      expect(message).not.toContain("no longer has a matching active gateway token");
    });
  });
});
