import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { SERVICE_AUDIT_CODES } from "../daemon/service-audit.js";
import {
  applyServiceAuditToInstallPlan,
  canRepairRuntime,
  formatGatewayServiceRepairPreview,
  hasRepairableServiceDefinitionDrift,
  isAdvisoryMallocArenaMaxWarning,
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

  it("relies on the native audit decision for allocator ownership", () => {
    expect(
      isOperatorOwnedServiceIssue(
        issue,
        {
          programArguments: ["node", "gateway"],
          mallocArenaMaxUnset: ["8"],
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
        },
        { MALLOC_ARENA_MAX: "inline" },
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
      ),
    ).toBe(false);
  });

  it("keeps unattended definition and installation repairs available while omitting unverified MALLOC_ARENA_MAX", () => {
    const verificationNote =
      "Could not verify whether the systemd user manager inherits MALLOC_ARENA_MAX; the allocator check is incomplete, so Doctor will leave MALLOC_ARENA_MAX unchanged.";
    const unverifiedCleanAudit = {
      ok: true,
      issues: [],
      definitionNotes: [verificationNote],
      preserveMissingMallocArenaMax: true as const,
    };
    expect(hasRepairableServiceDefinitionDrift(unverifiedCleanAudit)).toBe(false);

    const unverifiedKillModeAudit = {
      ok: false,
      issues: [
        {
          code: SERVICE_AUDIT_CODES.systemdKillModeControlGroup,
          message: "KillMode=mixed is required",
          level: "recommended" as const,
        },
      ],
      definitionDrift: [
        {
          kind: "outdated" as const,
          key: "Service.KillMode",
          current: "control-group",
          expected: "mixed",
          message: "Systemd Service.KillMode differs from the installer value mixed.",
        },
      ],
      definitionNotes: [verificationNote],
      preserveMissingMallocArenaMax: true as const,
    };
    expect(hasRepairableServiceDefinitionDrift(unverifiedKillModeAudit)).toBe(true);
    expect(isServiceDefinitionOnlyRepair(unverifiedKillModeAudit)).toBe(true);

    const unverifiedInstallAudit = {
      ok: false,
      issues: [
        {
          code: SERVICE_AUDIT_CODES.gatewayEntrypointMismatch,
          message: "Gateway service entrypoint does not match the current install.",
          level: "recommended" as const,
        },
      ],
      definitionNotes: [verificationNote],
      preserveMissingMallocArenaMax: true as const,
    };
    expect(isServiceInstallationOnlyRepair(unverifiedInstallAudit)).toBe(true);

    const plan = {
      runtime: "node" as const,
      programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
      environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
      environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
    };
    const preservedPlan = applyServiceAuditToInstallPlan(plan, unverifiedKillModeAudit);
    expect(preservedPlan.environment).toEqual({ PATH: "/usr/bin:/bin" });
    expect(Object.hasOwn(preservedPlan.environment, "MALLOC_ARENA_MAX")).toBe(false);
    expect(preservedPlan.environmentValueSources).toEqual({ PATH: "inline" });
    expect(applyServiceAuditToInstallPlan(plan, {})).toBe(plan);

    const managedWithSibling = applyServiceAuditToInstallPlan(
      {
        ...plan,
        environment: {
          PATH: "/usr/bin:/bin",
          MALLOC_ARENA_MAX: "2",
          TAVILY_API_KEY: "tvly-test",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "MALLOC_ARENA_MAX,TAVILY_API_KEY",
        },
        environmentValueSources: {
          PATH: "inline",
          MALLOC_ARENA_MAX: "inline",
          TAVILY_API_KEY: "file",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "inline",
        },
      },
      unverifiedKillModeAudit,
    );
    expect(managedWithSibling.environment).toEqual({
      PATH: "/usr/bin:/bin",
      TAVILY_API_KEY: "tvly-test",
      OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "TAVILY_API_KEY",
    });
    expect(managedWithSibling.environmentValueSources).toEqual({
      PATH: "inline",
      TAVILY_API_KEY: "file",
      OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "inline",
    });

    const managedOnlyAllocator = applyServiceAuditToInstallPlan(
      {
        ...plan,
        environment: {
          PATH: "/usr/bin:/bin",
          MALLOC_ARENA_MAX: "2",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "MALLOC_ARENA_MAX",
        },
        environmentValueSources: {
          PATH: "inline",
          MALLOC_ARENA_MAX: "inline",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "inline",
        },
      },
      unverifiedKillModeAudit,
    );
    expect(managedOnlyAllocator.environment).toEqual({ PATH: "/usr/bin:/bin" });
    expect(managedOnlyAllocator.environmentValueSources).toEqual({ PATH: "inline" });
  });

  it("treats allocator-only warnings as advisory on source installs, non-package layouts, or blocked audits", () => {
    const unknownEdit = {
      kind: "unknown-edit" as const,
      key: "Service.MemoryMax",
      reason: "The installer would replace a custom directive in the managed unit.",
      message: "Custom systemd Service.MemoryMax; not changed.",
    };
    const packageLayout = {
      serviceLayout: { entrypointSourceCheckout: false },
      expectedLayout: { entrypointSourceCheckout: false, packageRootReal: "/pkg/openclaw" },
    };
    const sourceCheckoutLayout = {
      serviceLayout: { entrypointSourceCheckout: true },
      expectedLayout: { entrypointSourceCheckout: true, packageRootReal: "/repo/openclaw" },
    };
    expect(
      isAdvisoryMallocArenaMaxWarning({
        ok: false,
        issues: [issue],
        definitionDrift: [unknownEdit, drift],
      }),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning({
        ok: false,
        issues: [issue],
        definitionDriftError: "Systemd definition inspection could not be completed.",
      }),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [issue],
          definitionDrift: [drift],
        },
        sourceCheckoutLayout,
      ),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [issue],
          definitionDrift: [drift],
        },
        {
          serviceLayout: { entrypointSourceCheckout: true },
          expectedLayout: { entrypointSourceCheckout: false, packageRootReal: "/pkg/openclaw" },
        },
      ),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [issue],
          definitionDrift: [drift],
        },
        {
          serviceLayout: {},
          expectedLayout: {},
        },
      ),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [
            issue,
            {
              code: SERVICE_AUDIT_CODES.gatewayRuntimeProbeFailed,
              message: "Gateway service Node runtime check failed.",
              level: "recommended",
            },
          ],
          definitionDrift: [drift],
        },
        packageLayout,
      ),
    ).toBe(true);
    expect(
      isAdvisoryMallocArenaMaxWarning({
        ok: false,
        issues: [issue],
        definitionDrift: [drift],
      }),
    ).toBe(false);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [issue],
          definitionDrift: [drift],
        },
        packageLayout,
      ),
    ).toBe(false);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [
            issue,
            {
              code: SERVICE_AUDIT_CODES.systemdKillModeControlGroup,
              message: "KillMode=mixed is required",
              level: "recommended",
            },
          ],
          definitionDrift: [unknownEdit, drift],
        },
        sourceCheckoutLayout,
      ),
    ).toBe(false);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: false,
          issues: [
            issue,
            {
              code: SERVICE_AUDIT_CODES.gatewayTokenEmbedded,
              message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
              level: "recommended",
            },
          ],
          definitionDrift: [drift],
        },
        sourceCheckoutLayout,
      ),
    ).toBe(false);
    expect(
      isAdvisoryMallocArenaMaxWarning(
        {
          ok: true,
          issues: [],
          definitionDrift: [unknownEdit],
        },
        sourceCheckoutLayout,
      ),
    ).toBe(false);
  });

  it("keeps confirmed config reinstall route eligible when MALLOC_ARENA_MAX is the only outdated drift alongside config issues", () => {
    for (const configIssue of [
      {
        code: SERVICE_AUDIT_CODES.gatewayTokenEmbedded,
        message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
        level: "recommended" as const,
      },
      {
        code: SERVICE_AUDIT_CODES.gatewayPasswordEmbedded,
        message: "Gateway service embeds OPENCLAW_GATEWAY_PASSWORD and should be reinstalled.",
        level: "recommended" as const,
      },
      {
        code: SERVICE_AUDIT_CODES.gatewayProxyEnvEmbedded,
        message: "Gateway service embeds proxy environment values that should not be persisted.",
        environmentKeys: ["HTTP_PROXY"],
        level: "recommended" as const,
      },
      {
        code: SERVICE_AUDIT_CODES.gatewayPathNonMinimal,
        message: "Gateway service PATH includes version managers",
        level: "recommended" as const,
      },
      {
        code: SERVICE_AUDIT_CODES.gatewayRuntimeBun,
        message: "Bun runtime is unsupported",
        level: "recommended" as const,
      },
      {
        code: SERVICE_AUDIT_CODES.gatewayPortMismatch,
        message: "Gateway service port does not match current gateway config.",
        level: "recommended" as const,
      },
    ]) {
      const audit = {
        ok: false,
        issues: [configIssue, issue],
        definitionDrift: [drift],
      };
      expect(hasRepairableServiceDefinitionDrift(audit)).toBe(false);
      expect(isServiceDefinitionOnlyRepair(audit)).toBe(false);

      const preview = formatGatewayServiceRepairPreview({
        command: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/bin:/bin" },
        },
        managedDefinition: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/bin:/bin" },
        },
        plan: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
        },
        currentLayout: undefined,
        plannedLayout: undefined,
        missingSystemNode: false,
        runtimeIssues: audit.issues,
        definitionDrift: audit.definitionDrift,
      });
      expect(preview.preview).toContain("MALLOC_ARENA_MAX: not set -> 2");
    }

    const withHostOnlyIssue = {
      ok: false,
      issues: [
        issue,
        {
          code: SERVICE_AUDIT_CODES.systemdUserManagerStopTimeout,
          message: "Host shutdown limits Gateway drain",
          level: "recommended" as const,
          repair: "host" as const,
        },
        {
          code: SERVICE_AUDIT_CODES.systemdExecDelegation,
          message: "User manager lacks io",
          level: "recommended" as const,
          repair: "host" as const,
        },
      ],
      definitionDrift: [
        drift,
        {
          kind: "outdated" as const,
          key: "Service.Delegate",
          current: null,
          expected: "yes",
          message: "Systemd Service.Delegate differs from the installer value yes.",
        },
      ],
    };
    expect(hasRepairableServiceDefinitionDrift(withHostOnlyIssue)).toBe(true);
    expect(isServiceDefinitionOnlyRepair(withHostOnlyIssue)).toBe(true);

    const withPolicyAndToken = {
      ok: false,
      issues: [
        {
          code: SERVICE_AUDIT_CODES.gatewayTokenEmbedded,
          message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
          level: "recommended" as const,
        },
        {
          code: SERVICE_AUDIT_CODES.systemdKillModeControlGroup,
          message: "KillMode=mixed is required",
          level: "recommended" as const,
        },
        issue,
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
    expect(hasRepairableServiceDefinitionDrift(withPolicyAndToken)).toBe(true);
  });
});
