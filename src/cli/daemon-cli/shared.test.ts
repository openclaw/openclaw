import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import { buildSystemdCommandSnapshot } from "../../daemon/systemd-environment-files.js";
import { applyCliProfileEnv } from "../profile.js";
import {
  filterContainerGenericHints,
  projectDaemonServiceForJson,
  renderGatewayServiceStartHints,
  resolveRuntimeStatusColor,
} from "./shared.js";

describe("resolveRuntimeStatusColor", () => {
  it("maps known runtime states to expected theme colors", () => {
    expect(resolveRuntimeStatusColor("running")).toBe(theme.success);
    expect(resolveRuntimeStatusColor("stopped")).toBe(theme.error);
    expect(resolveRuntimeStatusColor("unknown")).toBe(theme.muted);
  });

  it("falls back to warning color for unexpected states", () => {
    expect(resolveRuntimeStatusColor("degraded")).toBe(theme.warn);
    expect(resolveRuntimeStatusColor(undefined)).toBe(theme.muted);
  });
});

describe("renderGatewayServiceStartHints", () => {
  beforeEach(() => {
    mockSystemAccountHome();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("replaces only installation advice in Nix mode", () => {
    const env: NodeJS.ProcessEnv = {};
    applyCliProfileEnv({ profile: "work", env });
    const existingHints = renderGatewayServiceStartHints(env);
    const hints = renderGatewayServiceStartHints({ ...env, OPENCLAW_NIX_MODE: "1" });

    expect(hints[0]).toContain("Nix mode detected; service install is disabled.");
    expect(hints.slice(1)).toEqual(existingHints.slice(1));
    expect(hints).toContain("openclaw --profile work gateway start");
  });

  it.each([
    {
      name: "the default profile",
      profile: "default",
      installCommand: "openclaw gateway install",
      startCommand: "openclaw gateway start",
    },
  ])(
    "recommends managed service commands for $name",
    ({ profile, installCommand, startCommand }) => {
      const env: NodeJS.ProcessEnv = {};
      applyCliProfileEnv({ profile, env });
      expect(renderGatewayServiceStartHints(env).slice(0, 2)).toEqual([
        installCommand,
        startCommand,
      ]);
    },
  );

  it("prepends a single container restart hint when OPENCLAW_CONTAINER_HINT is set", () => {
    expect(
      renderGatewayServiceStartHints({
        OPENCLAW_CONTAINER_HINT: "openclaw-demo-container",
        OPENCLAW_PROFILE: "work",
      } as NodeJS.ProcessEnv),
    ).toEqual([
      "Restart the container or the service that manages it for openclaw-demo-container.",
    ]);
  });
});

describe("filterContainerGenericHints", () => {
  it("drops the generic container foreground hint when OPENCLAW_CONTAINER_HINT is set", () => {
    expect(
      filterContainerGenericHints(
        [
          "systemd user services are unavailable; install/enable systemd or run the gateway under your supervisor.",
          "If you're in a container, run the gateway in the foreground instead of as a service: `openclaw gateway run`.",
        ],
        { OPENCLAW_CONTAINER_HINT: "openclaw-demo-container" } as NodeJS.ProcessEnv,
      ),
    ).toStrictEqual([]);
  });
});

describe("projectDaemonServiceForJson", () => {
  it("keeps raw systemd unset values and internal allocator unset metadata out of status JSON", async () => {
    const snapshot = await buildSystemdCommandSnapshot({
      programArguments: ["/usr/bin/node", "/opt/openclaw/dist/index.js", "gateway"],
      workingDirectory: "/srv/openclaw",
      inlineEnvironment: {
        OPENCLAW_PROFILE: "work",
        SYNTHETIC_TOKEN: "secret-value-123",
      },
      environmentFileSpecs: [],
      unsetEnvironment: ["SYNTHETIC_TOKEN=secret-value-123", "MALLOC_ARENA_MAX=8"],
    });

    expect(snapshot.mallocArenaMaxUnset).toEqual(["8"]);
    expect(JSON.stringify(snapshot)).not.toMatch(
      /SYNTHETIC_TOKEN|secret-value-123|unsetEnvironment/,
    );

    const projected = projectDaemonServiceForJson(
      {
        command: {
          ...snapshot,
          managedDefinition: {
            programArguments: snapshot.programArguments,
            mallocArenaMaxUnset: "any",
          },
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
          definitionPaths: ["/home/test/.config/systemd/user/openclaw-gateway.service"],
        },
      },
      { includeDefinitionPaths: false },
    );

    expect(projected.command).not.toHaveProperty("mallocArenaMaxUnset");
    expect(projected.command).not.toHaveProperty("unsetEnvironment");
    expect(projected.command).not.toHaveProperty("managedDefinition");
    expect(projected.command).not.toHaveProperty("managedOverrides");
    expect(projected.command?.environment).toEqual({ OPENCLAW_PROFILE: "work" });
    expect(JSON.stringify(projected)).not.toMatch(
      /SYNTHETIC_TOKEN|secret-value-123|unsetEnvironment|mallocArenaMaxUnset/,
    );
  });
});
