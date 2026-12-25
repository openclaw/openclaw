import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { SERVICE_AUDIT_CODES } from "../daemon/service-audit.js";
import {
  canRepairRuntime,
  hasRepairableServiceDefinitionDrift,
  isOperatorOwnedServiceIssue,
  isServiceDefinitionOnlyRepair,
  isServiceInstallationOnlyRepair,
} from "./doctor-service-audit.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Doctor temporary egress environment repair", () => {
  const issue = {
    code: SERVICE_AUDIT_CODES.gatewayEgressProxyEnvEmbedded,
    environmentKeys: ["NODE_EXTRA_CA_CERTS"],
    message: "temporary egress trust",
  };
  const audit = {
    ok: false,
    issues: [issue],
    definitionDrift: [
      {
        kind: "outdated" as const,
        key: "Environment.NODE_EXTRA_CA_CERTS",
        current: "<process-owned>",
        expected: "<removed>",
        message: "temporary egress trust",
      },
    ],
  };

  it("allows --fix through the existing definition-repair policy", () => {
    expect(hasRepairableServiceDefinitionDrift(audit)).toBe(true);
    expect(isServiceDefinitionOnlyRepair(audit)).toBe(true);
  });

  it("keeps operator drop-ins outside the managed repair", () => {
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          managedOverrides: { environment: { keys: ["NODE_EXTRA_CA_CERTS"] } },
        },
        {},
      ),
    ).toBe(true);
  });
});

describe("Doctor systemd MALLOC_ARENA_MAX repair", () => {
  const issue = {
    code: SERVICE_AUDIT_CODES.gatewayMallocArenaMaxMissing,
    environmentKeys: ["MALLOC_ARENA_MAX"],
    message: "Gateway service does not set MALLOC_ARENA_MAX",
    level: "recommended" as const,
  };
  const drift = {
    kind: "outdated" as const,
    key: "Environment.MALLOC_ARENA_MAX",
    current: null,
    expected: "2",
    message: "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
  };

  it("allows standalone and combined definition/installation repairs without prompts", () => {
    const standalone = { ok: false, issues: [issue], definitionDrift: [drift] };
    expect(hasRepairableServiceDefinitionDrift(standalone)).toBe(true);
    expect(isServiceDefinitionOnlyRepair(standalone)).toBe(true);

    const withPolicy = {
      ok: false,
      issues: [
        issue,
        {
          code: SERVICE_AUDIT_CODES.systemdKillModeControlGroup,
          message: "KillMode=mixed is required",
          level: "recommended" as const,
        },
      ],
      definitionDrift: [
        drift,
        {
          kind: "outdated" as const,
          key: "Service.KillMode",
          current: "control-group",
          expected: "mixed",
          message: "Systemd Service.KillMode differs from the installer value mixed.",
        },
      ],
    };
    expect(hasRepairableServiceDefinitionDrift(withPolicy)).toBe(true);
    expect(isServiceDefinitionOnlyRepair(withPolicy)).toBe(true);

    const withInstallDrift = {
      ok: false,
      issues: [
        issue,
        {
          code: SERVICE_AUDIT_CODES.gatewayEntrypointMismatch,
          message: "Gateway service entrypoint does not match the current install.",
          level: "recommended" as const,
        },
      ],
      definitionDrift: [drift],
    };
    expect(isServiceInstallationOnlyRepair(withInstallDrift)).toBe(true);
    expect(
      isServiceInstallationOnlyRepair({
        ...withInstallDrift,
        definitionDrift: [
          drift,
          {
            kind: "outdated" as const,
            key: "Service.KillMode",
            current: "control-group",
            expected: "mixed",
            message: "Systemd Service.KillMode differs from the installer value mixed.",
          },
        ],
      }),
    ).toBe(false);
  });

  it("keeps automatic runtime repair eligible alongside missing MALLOC_ARENA_MAX", async () => {
    const root = tempDirs.make("doctor-malloc-runtime-");
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
    const entrypoint = path.join(root, "dist", "index.js");
    await fs.writeFile(entrypoint, "export {};\n");
    const command = {
      programArguments: ["/home/test/.nvm/versions/node/v22.0.0/bin/node", entrypoint, "gateway"],
      environment: { PATH: "/usr/bin:/bin" },
    };
    const plan = {
      runtime: "node" as const,
      programArguments: ["/usr/bin/node", entrypoint, "gateway"],
      environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
    };
    await expect(
      canRepairRuntime(
        {
          ok: false,
          issues: [
            issue,
            {
              code: SERVICE_AUDIT_CODES.gatewayRuntimeNode,
              message: "unsupported Node",
              level: "recommended",
            },
          ],
          definitionDrift: [drift],
        },
        command,
        plan,
        {
          execStart: command.programArguments.join(" "),
          entrypoint,
          entrypointReal: entrypoint,
          packageRoot: root,
          packageRootReal: root,
          entrypointSourceCheckout: false,
        },
        "linux",
      ),
    ).resolves.toBe(true);
  });

  it("keeps operator MALLOC_ARENA_MAX drop-ins outside managed repair", () => {
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          managedOverrides: { environment: { keys: ["MALLOC_ARENA_MAX"] } },
        },
        { MALLOC_ARENA_MAX: "inline" },
        { MALLOC_ARENA_MAX: "2" },
      ),
    ).toBe(true);
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          unsetEnvironment: ["MALLOC_ARENA_MAX"],
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
        },
        { MALLOC_ARENA_MAX: "inline" },
        { MALLOC_ARENA_MAX: "2" },
      ),
    ).toBe(true);
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          unsetEnvironment: ["MALLOC_ARENA_MAX=2"],
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
        },
        { MALLOC_ARENA_MAX: "inline" },
        { MALLOC_ARENA_MAX: "2" },
      ),
    ).toBe(true);
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          unsetEnvironment: ["MALLOC_ARENA_MAX=8"],
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
        },
        { MALLOC_ARENA_MAX: "inline" },
        { MALLOC_ARENA_MAX: "2" },
      ),
    ).toBe(false);
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          managedOverrides: { environment: { keys: ["OTHER_KEY"] } },
        },
        { MALLOC_ARENA_MAX: "inline" },
        { MALLOC_ARENA_MAX: "2" },
      ),
    ).toBe(false);
  });
});
