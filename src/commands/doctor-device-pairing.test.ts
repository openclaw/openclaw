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

  it("advises rotating with full scopes when the cached token is narrower than the gateway record", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({
            deviceId: identity.deviceId,
            roles: ["operator"],
            scopes: ["operator.read", "operator.write", "operator.admin"],
            tokens: [
              {
                role: "operator",
                scopes: ["operator.read", "operator.write", "operator.admin"],
                createdAtMs: 1,
              },
            ],
          }),
        ],
      });
      const stored = await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "operator",
        token: "synthetic-narrow-token",
        scopes: ["operator.read"],
      });
      expect(stored).not.toBeNull();

      const findings = await collect("local", true);

      expect(findings).toHaveLength(1);
      expect(findings[0]?.requirement).toBe("local-scopes-mismatch");
      expectText(findings[0]?.message ?? "", [
        "Cached scopes [operator.read], gateway scopes [operator.admin, operator.read, operator.write]",
        "Reconnecting alone keeps the cached scopes while the token is unchanged",
        "Rotate the token with openclaw devices rotate --device " +
          identity.deviceId +
          " --role operator",
        "Then, before running any other command on this device, reconnect with shared gateway auth from a client that requests all of its gateway scopes [operator.admin, operator.read, operator.write], such as openclaw tui",
        "A command that connects first would cache only the scopes it requests",
      ]);
      expect(findings[0]?.message).not.toContain(
        "Reconnect with shared gateway auth to refresh it",
      );
    });
  });

  it("treats cached operator scopes as equivalent when operator.admin covers them", async () => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({
            deviceId: identity.deviceId,
            roles: ["operator"],
            scopes: ["operator.read", "operator.write", "operator.admin"],
            tokens: [
              {
                role: "operator",
                scopes: ["operator.read", "operator.write", "operator.admin"],
                createdAtMs: 1,
              },
            ],
          }),
        ],
      });
      const stored = await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "operator",
        token: "synthetic-tui-token",
        scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals"],
      });
      expect(stored).not.toBeNull();

      const findings = await collect("local", true);

      expect(findings).toEqual([]);
    });
  });

  it.each([
    { name: "current empty-scope cache", stale: false, requirement: "local-scopes-mismatch" },
    { name: "stale empty-scope cache", stale: true, requirement: "local-token-stale" },
  ])("reuses the legacy node --no-scopes repair for a $name", async ({ stale, requirement }) => {
    await withApprovedOperatorPairing(async ({ identity }) => {
      callGatewayMock.mockResolvedValue({
        pending: [],
        paired: [
          pairedDevice({
            deviceId: identity.deviceId,
            roles: ["operator", "node"],
            scopes: ["operator.read"],
            tokens: [
              {
                role: "operator",
                scopes: ["operator.read"],
                createdAtMs: 1,
              },
              {
                role: "node",
                scopes: ["operator.read"],
                createdAtMs: 1,
              },
            ],
          }),
        ],
      });
      const stored = await seedDeviceAuthToken({
        deviceId: identity.deviceId,
        role: "node",
        token: "synthetic-empty-node-token",
        scopes: [],
      });
      expect(stored).not.toBeNull();
      if (stale) {
        const { resolveStateDir } = await import("../config/paths.js");
        const dbPath = path.join(resolveStateDir(), "client", "credentials.sqlite");
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(dbPath);
        try {
          const result = db
            .prepare("UPDATE device_auth_tokens SET updated_at_ms = ? WHERE role = ?")
            .run(0, "node");
          expect(result.changes).toBe(1);
          const updated = db
            .prepare("SELECT updated_at_ms FROM device_auth_tokens WHERE role = ?")
            .get("node") as { updated_at_ms: number };
          expect(updated.updated_at_ms).toBe(0);
        } finally {
          db.close();
        }
      }

      const findings = await collect("local", true);

      const localFindings = findings.filter((finding) => finding.path === "identity.device-auth");
      expect(localFindings).toHaveLength(1);
      expect(localFindings[0]?.requirement).toBe(requirement);
      expect(localFindings[0]?.fixHint).toContain("--no-scopes");
      expect(localFindings[0]?.fixHint).not.toContain("Or rotate again with");
      expect(findings).toContainEqual(
        expect.objectContaining({
          requirement: "token-outside-approved-scope",
          target: identity.deviceId + ":node",
          fixHint: expect.stringContaining("--no-scopes"),
        }),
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
