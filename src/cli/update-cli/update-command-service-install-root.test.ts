import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { inspectManagedGatewayServiceBeforeUpdate } from "./update-command-service-plan.js";
import { revalidateManagedGatewayServiceAfterUpdate } from "./update-command-service-revalidation.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const itOnPosix = it.skipIf(process.platform === "win32");
let home: string;

beforeEach(() => {
  home = dirs.make("update-service-install-root-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  mockSystemAccountHome();
});

afterEach(restoreMocksAndEnvs);

async function writeInstall(root: string, version: string) {
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "dist", "index.js"), "export {};\n");
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "openclaw", version }),
  );
}

function stoppedService(root: string): GatewayServiceState {
  return {
    installed: true,
    running: false,
    loadState: { status: "loaded" },
    env: { HOME: home },
    command: {
      programArguments: [process.execPath, path.join(root, "dist", "index.js"), "gateway"],
    },
    definitionMutationCapability: { kind: "writable" },
    runtime: { status: "stopped", systemd: { managerUid: 1000 } },
  };
}

async function pnpmStoreLayout() {
  const store = path.join(home, "pnpm-home", "store", "v11", "links", "@", "openclaw");
  const previous = path.join(store, "2026.11.4", "hash-a", "node_modules", "openclaw");
  const next = path.join(store, "2026.11.5", "hash-b", "node_modules", "openclaw");
  const entry = path.join(home, "pnpm-home", "global", "v11", "group", "node_modules", "openclaw");
  await writeInstall(previous, "2026.11.4");
  await writeInstall(next, "2026.11.5");
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.symlink(previous, entry);
  const state = stoppedService(await fs.realpath(previous));
  const verdict = await inspectManagedGatewayServiceBeforeUpdate({ root: entry, state });
  const before = { serviceEnv: state.env, serviceManagerUid: 1000, serviceUpdateVerdict: verdict };
  const swap = async () => {
    await fs.unlink(entry);
    await fs.symlink(next, entry);
  };
  return { previous, entry, verdict, before, swap };
}

itOnPosix.each([
  ["old store kept", "restarts"],
  ["old store pruned", "restarts"],
  ["another installation", "refuses"],
  ["an edited definition", "refuses"],
] as const)(
  "after a pnpm package update (%s) revalidation %s the stopped service",
  async (change, outcome) => {
    const layout = await pnpmStoreLayout();
    expect(layout.verdict).toMatchObject({ kind: "owned", refreshDefinition: true });
    await layout.swap();
    const state = stoppedService(await fs.realpath(layout.previous));
    if (change === "old store pruned") {
      await fs.rm(path.dirname(path.dirname(layout.previous)), { recursive: true });
    } else if (change === "another installation") {
      const elsewhere = path.join(home, "elsewhere", "openclaw");
      await writeInstall(elsewhere, "2026.11.5");
      state.command = stoppedService(elsewhere).command;
    } else if (change === "an edited definition") {
      state.command?.programArguments.push("--verbose");
    }

    const revalidated = revalidateManagedGatewayServiceAfterUpdate({
      state,
      root: layout.entry,
      preManagedServiceStop: layout.before,
      allowInstallRootChange: true,
    });
    await (outcome === "restarts"
      ? expect(revalidated).resolves.toMatchObject({
          kind: "owned",
          requiresInstallRootRefresh: true,
        })
      : expect(revalidated).rejects.toThrow(
          "Gateway service ownership or manager identity changed",
        ));
  },
);

itOnPosix.each([
  ["package", "unknown", true, undefined],
  ["package", "unknown", false, "/etc/systemd/user/openclaw-gateway.service"],
  ["git", "unknown", true, undefined],
  ["package", "writable", false, undefined],
] as const)(
  "a %s update plan with a %s service definition previews the staging refusal: %s (%s)",
  async (updateInstallKind, kind, refused, sourcePath) => {
    const root = path.join(home, "npm", "lib", "node_modules", "openclaw");
    await writeInstall(root, "2026.11.4");
    const dropIn = path.join(home, ".config/systemd/user/openclaw-gateway.service.d/50-x.conf");
    const state = stoppedService(await fs.realpath(root));
    if (sourcePath && state.command) {
      state.command.sourcePath = sourcePath;
    }
    state.definitionMutationCapability =
      kind === "writable"
        ? { kind }
        : { kind, reason: "unsafe-permissions", artifact: "service-file", path: dropIn };

    const verdict = await inspectManagedGatewayServiceBeforeUpdate({
      root,
      state,
      updateInstallKind,
    });

    expect(verdict).toMatchObject({ kind: "owned", refreshDefinition: kind === "writable" });
    expect(verdict.kind === "owned" ? verdict.definitionRefusal : "not owned").toBe(
      refused
        ? `SERVICE_DEFINITION_UNKNOWN: [unsafe-permissions] The service file ${JSON.stringify(dropIn)} is group/world-writable. Inspect ownership and permissions locally. If the path is yours and not intentionally shared, remove group/other write access with chmod go-w <path>, then retry. Use 0700 for private directories; ask the deployment owner about shared paths. Do not use recursive chmod or sudo to bypass this check.`
        : undefined,
    );
  },
);

itOnPosix.each([
  { name: "with drop-in overrides", hasOverrides: true },
  { name: "without drop-in overrides", hasOverrides: false },
] as const)(
  "keeps update admission fingerprints stable across allocator unset metadata ($name)",
  async ({ hasOverrides }) => {
    const root = path.join(home, "npm", "lib", "node_modules", "openclaw");
    await writeInstall(root, "2026.12.25");
    const realRoot = await fs.realpath(root);
    const baseState = stoppedService(realRoot);
    const baseCommand = {
      ...baseState.command!,
      environment: { PATH: "/usr/bin:/bin" },
      managedDefinition: {
        programArguments: [...baseState.command!.programArguments],
        environment: { PATH: "/usr/bin:/bin" },
      },
      managedOverrides: hasOverrides ? { environment: { keys: ["MALLOC_ARENA_MAX"] } } : {},
    };
    const annotatedCommand = {
      ...baseCommand,
      mallocArenaMaxUnset: ["8"],
      managedDefinition: {
        ...baseCommand.managedDefinition,
        mallocArenaMaxUnset: "any" as const,
      },
      managedOverrides: hasOverrides
        ? {
            environment: {
              keys: ["MALLOC_ARENA_MAX"],
              unsetOnlyKeys: ["MALLOC_ARENA_MAX"],
            },
          }
        : {},
    };

    const baseVerdict = await inspectManagedGatewayServiceBeforeUpdate({
      root: realRoot,
      state: { ...baseState, command: baseCommand },
    });
    const annotatedVerdict = await inspectManagedGatewayServiceBeforeUpdate({
      root: realRoot,
      state: { ...baseState, command: annotatedCommand },
    });

    expect(baseVerdict.kind).toBe("owned");
    expect(annotatedVerdict.kind).toBe("owned");
    if (baseVerdict.kind === "owned" && annotatedVerdict.kind === "owned") {
      expect(annotatedVerdict.fingerprint).toBe(baseVerdict.fingerprint);
    }
  },
);
