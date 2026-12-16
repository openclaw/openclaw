import os from "node:os";
import { vi } from "vitest";
import type { GatewayService } from "./service.js";

export function pathLikeToString(pathname: unknown): string {
  if (typeof pathname === "string") {
    return pathname;
  }
  if (pathname instanceof URL) {
    return pathname.pathname;
  }
  if (pathname instanceof Uint8Array) {
    return Buffer.from(pathname).toString("utf8");
  }
  return "";
}

export function mockSystemAccountHome(): void {
  let account: ReturnType<typeof os.userInfo>;
  try {
    account = os.userInfo();
  } catch (error) {
    const home = process.env.HOME;
    if (
      !home ||
      !(error instanceof Error) ||
      !("syscall" in error) ||
      error.syscall !== "uv_os_get_passwd"
    ) {
      throw error;
    }
    account = {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      username: process.env.USER ?? "openclaw-test",
      homedir: home,
      shell: process.env.SHELL ?? "",
    };
  }
  const homedir = () => {
    const home = process.env.HOME ?? account.homedir;
    return typeof home === "string" ? home : home.toString();
  };
  vi.spyOn(os, "homedir").mockImplementation(homedir);
  vi.spyOn(os, "userInfo").mockImplementation(() => ({ ...account, homedir: homedir() }));
}

export type SystemdManagerSnapshotFixture = {
  programArguments: string[];
  executable?: string;
  workingDirectory?: string;
  environment?: string[];
  environmentFiles?: Array<[string, boolean]>;
  unsetEnvironment?: string[];
  fragmentPath?: string;
  dropInPaths?: string[];
  needDaemonReload?: boolean;
  loadState?: string;
};

export function buildSystemdManagerPropertyOutput(snapshot: SystemdManagerSnapshotFixture): string {
  const executable = snapshot.executable ?? snapshot.programArguments[0];
  return [
    {
      type: "a(sasbttttuii)",
      data: [[executable, snapshot.programArguments, false, 0, 0, 0, 0, 0, 0, 0]],
    },
    { type: "s", data: snapshot.workingDirectory ?? "" },
    { type: "as", data: snapshot.environment ?? [] },
    { type: "a(sb)", data: snapshot.environmentFiles ?? [] },
    { type: "as", data: snapshot.unsetEnvironment ?? [] },
  ]
    .map((property) => JSON.stringify(property))
    .join("\n");
}

export function buildSystemdUnitPropertyOutput(
  params: Pick<SystemdManagerSnapshotFixture, "dropInPaths" | "needDaemonReload" | "loadState"> & {
    fragmentPath: string;
  },
): string {
  return [
    JSON.stringify({ type: "s", data: params.fragmentPath }),
    JSON.stringify({ type: "as", data: params.dropInPaths ?? [] }),
    JSON.stringify({ type: "b", data: params.needDaemonReload ?? false }),
    JSON.stringify({ type: "s", data: params.loadState ?? "loaded" }),
    JSON.stringify({ type: "s", data: "enabled" }),
    JSON.stringify({ type: "s", data: "active" }),
    JSON.stringify({ type: "b", data: true }),
    JSON.stringify({ type: "b", data: false }),
  ].join("\n");
}

export function createMockGatewayService(overrides: Partial<GatewayService> = {}): GatewayService {
  return {
    label: "LaunchAgent",
    loadedText: "loaded",
    notLoadedText: "not loaded",
    stage: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    uninstall: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    restart: vi.fn(async () => ({ outcome: "completed" as const })),
    isLoaded: vi.fn(async () => false),
    isEnabled: vi.fn(async () => true),
    readCommand: vi.fn(async () => null),
    readRuntime: vi.fn(async () => ({ status: "stopped" as const })),
    ...overrides,
  };
}

export const managerlessPreflightCases = [
  ...(["git", "package"] as const).flatMap((updateInstallKind) =>
    ([false, true] as const).map((shouldRestart) => ({
      updateInstallKind,
      shouldRestart,
      condition: "absent",
      portUsage: "free" as const,
      portSource: "env" as const,
    })),
  ),
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "installed" },
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "node absent" },
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "node installed" },
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "global definition" },
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "unreadable" },
  { updateInstallKind: "package" as const, shouldRestart: true, condition: "manager" },
  {
    updateInstallKind: "package" as const,
    shouldRestart: true,
    condition: "busy port",
    portUsage: "busy" as const,
    portSource: "env" as const,
  },
  {
    updateInstallKind: "package" as const,
    shouldRestart: true,
    condition: "configured busy port",
    portUsage: "busy" as const,
    portSource: "config" as const,
  },
  {
    updateInstallKind: "package" as const,
    shouldRestart: true,
    condition: "unknown port",
    portUsage: "unknown" as const,
    portSource: "env" as const,
  },
];
