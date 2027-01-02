import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runClientCredentialOperationAsync } from "../infra/client-credential-async.js";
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
const selectedCliProfileMock = vi.hoisted(() => vi.fn<() => string | undefined>());

// mock-isolation: exercise pairing diagnostics without opening Gateway connections.
vi.mock("../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGatewayMock(...args),
}));

vi.mock("../cli/profile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/profile.js")>()),
  getSelectedCliProfile: selectedCliProfileMock,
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
    selectedCliProfileMock.mockReset();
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

  it.each([
    { command: "openclaw doctor --fix" },
    { profile: "work", selected: "work", command: "openclaw --profile work doctor --fix" },
    {
      profile: "default",
      selected: "default",
      command: "openclaw --profile default doctor --fix",
    },
    { profile: "dev", selected: "dev", command: "openclaw --profile dev doctor --fix" },
    { profile: "work", command: "openclaw doctor --fix with OPENCLAW_PROFILE=work set" },
    { profile: "default", command: "openclaw doctor --fix with OPENCLAW_PROFILE=default set" },
    { profile: "dev", command: "openclaw doctor --fix with OPENCLAW_PROFILE=dev set" },
    { profile: "not valid", command: "openclaw doctor --fix" },
    {
      container: "gateway",
      command:
        "openclaw doctor --fix in a one-off container with the same image, mounts, and environment (https://docs.openclaw.ai/install/docker#upgrading-container-images)",
    },
    {
      profile: "work",
      selected: "work",
      container: "gateway",
      command:
        "openclaw --profile work doctor --fix in a one-off container with the same image, mounts, and environment (https://docs.openclaw.ai/install/docker#upgrading-container-images)",
    },
  ])(
    "repairs legacy pairing and device-auth files with the checked setup (%o)",
    async ({ profile, selected, container, command }) => {
      await withState(async (state) => {
        await state.writeText("devices/paired.json", legacyDeviceAuthContents);
        await state.writeText("identity/device-auth.json", legacyDeviceAuthContents);
        selectedCliProfileMock.mockReturnValue(selected);
        await withEnvAsync(
          { OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: container },
          async () => {
            const findings = (await collect("local")).filter((finding) =>
              finding.requirement?.endsWith("-legacy-file"),
            );
            expect(findings).toHaveLength(2);
            for (const finding of findings) {
              expect.soft(finding.message).toContain(`Stop the Gateway and run ${command}`);
              expect.soft(finding.fixHint).toContain(`Stop the Gateway and run ${command} to `);
            }
          },
        );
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

  it.each(["local", "local:0123abcd", "wss://other.example", null])(
    "skips foreign or undecodable scoped auth (%s) and still checks plain roles",
    async (gateway) => {
      await withApprovedOperatorPairing(async ({ identity: { deviceId } }) => {
        const gatewayComponent =
          gateway === null ? "A" : Buffer.from(gateway).toString("base64url");
        for (const role of ["operator", "node"]) {
          await seedDeviceAuthToken({
            deviceId,
            role: `v2.${gatewayComponent}.${Buffer.from(role).toString("base64url")}`,
            token: `scoped-${role}-token`,
            scopes: [],
          });
        }
        expect(await collect("local")).toEqual([]);

        await seedDeviceAuthToken({
          deviceId,
          role: "operator",
          token: "plain-operator-token",
          scopes: ["operator.write"],
        });
        expect(await collect("local")).toEqual([
          expect.objectContaining({
            requirement: "local-scopes-mismatch",
            target: `${deviceId}:operator`,
          }),
        ]);
      });
    },
  );

  it.each(["home", "state-only"] as const)(
    "checks native scoped auth for the selected local Gateway (%s)",
    async (layout) => {
      await withOpenClawTestState(
        { layout, env: { OPENCLAW_TEST_FAST: "1", CFFIXED_USER_HOME: undefined } },
        async (state) => {
          using accountHome = vi
            .spyOn(await import("../config/paths.js"), "resolveSystemAccountHomeDir")
            .mockReturnValue(state.home);
          const { deviceId, publicKeyPem } = loadOrCreateDeviceIdentity();
          const pairing = await requestDevicePairing({
            deviceId,
            publicKey: publicKeyRawBase64UrlFromPem(publicKeyPem),
            role: "operator",
            scopes: ["operator.read"],
          });
          await approveDevicePairing(pairing.request.requestId, {
            callerScopes: ["operator.read"],
          });
          const gateway =
            layout === "home"
              ? "local"
              : `local:${createHash("sha256")
                  .update(await fs.realpath(state.stateDir))
                  .digest("hex")}`;
          const store = async (scopes: string[]) => {
            await runClientCredentialOperationAsync(state.env, {
              kind: "native.tokens.clear",
              device_id: deviceId,
              selector: { kind: "gateway", gateway },
            });
            await seedDeviceAuthToken({
              deviceId,
              role: "operator",
              token: "cached-token",
              scopes,
            });
            await runClientCredentialOperationAsync(state.env, {
              kind: "native.token.claim",
              device_id: deviceId,
              role: "operator",
              gateway,
            });
          };

          await store(["operator.read"]);
          expect(await collect("local")).toEqual([]);
          const otherGatewayIssuedAtMs = Date.now() + 10_000;
          {
            using _ = vi.spyOn(Date, "now").mockReturnValue(otherGatewayIssuedAtMs + 1);
            await seedDeviceAuthToken({
              deviceId,
              role: "operator",
              token: "other-gateway-token",
              scopes: ["operator.admin"],
            });
          }
          await withEnvAsync(
            { OPENCLAW_CONFIG_PATH: state.path("other-gateway", "openclaw.json") },
            async () => {
              const otherGatewayToken = {
                role: "operator",
                scopes: ["operator.admin"],
                createdAtMs: otherGatewayIssuedAtMs,
              };
              callGatewayMock.mockResolvedValue({
                pending: [pendingDevice()],
                paired: [
                  pairedDevice({
                    deviceId,
                    scopes: ["operator.admin"],
                    tokens: [otherGatewayToken],
                  }),
                ],
              });
              const collectOtherGateway = () =>
                collectDevicePairingHealthFindings({
                  cfg: { gateway: { mode: "local", port: 18790 } },
                  healthOk: true,
                });
              expect(await collectOtherGateway()).toEqual([
                expect.objectContaining({ requirement: "first-time" }),
              ]);
              otherGatewayToken.scopes = ["operator.read"];
              using _ = vi
                .spyOn(await import("../infra/device-pairing.js"), "getPairedDevice")
                .mockRejectedValueOnce(new Error("synthetic local pairing read failure"));
              expect(await collectOtherGateway()).toEqual([
                expect.objectContaining({ requirement: "first-time" }),
                expect.objectContaining({
                  requirement: "local-scopes-mismatch",
                  target: `${deviceId}:operator`,
                }),
                expect.objectContaining({
                  requirement: "local-device-auth-unreadable",
                  message: expect.stringContaining("synthetic local pairing read failure"),
                  fixHint: expect.stringContaining(await fs.realpath(state.stateDir)),
                }),
              ]);
            },
          );
          await clearDeviceAuthToken({ deviceId, role: "operator" });
          await store(["operator.admin"]);
          expect(await collect("local")).toEqual([
            expect.objectContaining({
              requirement: "local-scopes-mismatch",
              target: `${deviceId}:operator`,
            }),
          ]);
          await withEnvAsync({ HOME: state.path("another-shell-home") }, async () => {
            expect(await collect("local")).toEqual([
              expect.objectContaining({ requirement: "local-scopes-mismatch" }),
            ]);
          });
          accountHome.mockReturnValue(state.path("another-account-home"));
          await withEnvAsync({ CFFIXED_USER_HOME: state.home }, async () => {
            expect(await collect("local")).toEqual([
              expect.objectContaining({ requirement: "local-scopes-mismatch" }),
            ]);
          });
          accountHome.mockReturnValue(state.home);
          for (const override of [
            { OPENCLAW_GATEWAY_URL: "wss://other.example.test" },
            { OPENCLAW_GATEWAY_PORT: "18790" },
          ]) {
            await withEnvAsync(
              { OPENCLAW_GATEWAY_URL: undefined, OPENCLAW_GATEWAY_PORT: undefined, ...override },
              async () => {
                callGatewayMock.mockResolvedValueOnce({
                  pending: [],
                  paired: [
                    pairedDevice({
                      deviceId,
                      tokens: [{ role: "operator", scopes: ["operator.read"], createdAtMs: 1 }],
                    }),
                  ],
                });
                expect(await collect("local", true)).toEqual([]);
                callGatewayMock.mockRejectedValueOnce(new Error("Gateway unavailable"));
                const fallbackFindings = await collect("local", true);
                expect(fallbackFindings).toEqual([
                  expect.objectContaining({ requirement: "local-scopes-mismatch" }),
                ]);
                expect(fallbackFindings[0]?.fixHint).toContain(await fs.realpath(state.stateDir));
                expect(fallbackFindings[0]?.fixHint).not.toContain("devices rotate");
              },
            );
          }
          expect(
            await collectDevicePairingHealthFindings({
              cfg: { gateway: { mode: "local" } },
              env: { ...state.env, OPENCLAW_STATE_DIR: state.path("another-gateway") },
            }),
          ).toEqual([expect.objectContaining({ requirement: "local-scopes-mismatch" })]);

          await store(["operator.read"]);
          expect(await collect("local")).toEqual([]);
          {
            using _ = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
            expect((await rotateDeviceToken({ deviceId, role: "operator" })).ok).toBe(true);
          }
          const staleFindings = await collect("local");
          expect(staleFindings).toEqual([
            expect.objectContaining({
              requirement: "local-token-stale",
              target: `${deviceId}:operator`,
            }),
          ]);
          expect(staleFindings[0]?.fixHint).toContain(await fs.realpath(state.stateDir));
          expect(staleFindings[0]?.fixHint).not.toContain("devices rotate");
        },
      );
    },
  );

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
