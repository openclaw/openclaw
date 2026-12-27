import fs from "node:fs";
import os from "node:os";
import { z } from "zod";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { safeParseJsonWithSchema } from "../utils/zod-parse.js";
import { isContainerEnvironment } from "./container-environment.js";
import { readProcessMachineIdentity } from "./current-machine-identity.js";
import { isTruthyEnvValue } from "./env.js";
import { isLockOwnerDefinitelyStale } from "./stale-lock-file.js";
import { managedHandoffBootSchema } from "./update-managed-service-handoff-boot-schema.js";
import { createManagedHandoffBootIdentityReader } from "./update-managed-service-handoff-boot.js";

export const GATEWAY_OWNER_HEARTBEAT_MS = 15_000;
export const GATEWAY_OWNER_HEARTBEAT_STALE_MS = 90_000;

const [uuidBoot, windowsBoot, freebsdBoot] = managedHandoffBootSchema.options;
const host = z.string().min(1);
export const MachineIdentitySchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const GatewayProcessNamespaceSchema = z.discriminatedUnion("platform", [
  uuidBoot.extend({ host, platform: z.literal("linux"), pidNsInode: z.string().min(1) }),
  uuidBoot.extend({ host, platform: z.literal("darwin") }),
  windowsBoot.extend({ host, identity: windowsBoot.shape.identity.optional() }),
  freebsdBoot.extend({ host }),
]);
type ProcessNamespace = z.infer<typeof GatewayProcessNamespaceSchema>;
let processNamespace: { platform: NodeJS.Platform; value: ProcessNamespace | null } | undefined;

export function readGatewayLockProcessNamespace(): ProcessNamespace | null {
  if (
    processNamespace?.platform === process.platform &&
    (processNamespace.value !== null ||
      (process.platform !== "linux" && process.platform !== "android"))
  ) {
    return processNamespace.value;
  }
  try {
    const boot =
      process.platform === "win32"
        ? { platform: "win32" as const }
        : createManagedHandoffBootIdentityReader(process.env)();
    const value = GatewayProcessNamespaceSchema.parse({
      host: os.hostname(),
      ...boot,
      ...(boot.platform === "linux"
        ? {
            pidNsInode: fs.readlinkSync("/proc/self/ns/pid").match(/^pid:\[(\d+)\]$/u)?.[1],
          }
        : {}),
    });
    processNamespace = { platform: process.platform, value };
    return value;
  } catch {
    processNamespace = { platform: process.platform, value: null };
    return null;
  }
}

type GatewayLockHolder = Partial<Pick<LockPayload, "pid" | "processNamespace">> & {
  host?: string;
  heartbeatAt?: number;
};

export function readLockHeartbeat(lockPath: string): number | undefined {
  try {
    return fs.statSync(lockPath).mtimeMs;
  } catch {
    return undefined;
  }
}

function isForeignLinuxNamespace(
  owner: ProcessNamespace | undefined | null,
  current: ProcessNamespace | null,
) {
  return (
    owner?.platform === "linux" &&
    current?.platform === "linux" &&
    (owner.host !== current.host || owner.pidNsInode !== current.pidNsInode)
  );
}

export function describeUnconfirmedHolderRecovery(env: NodeJS.ProcessEnv = process.env) {
  return `Check which program uses that PID, and stop it only if it is an OpenClaw process that uses this state directory. If it is not, and no other OpenClaw process uses this state on this host or in a container sharing it, run \`${formatRecoveryCommand("openclaw gateway recover-lock", env)}\` with the same state directory`;
}

export function describeGatewayLockHolder(
  holder: GatewayLockHolder,
  lockPath?: string,
  localState?: "live" | "unknown" | "unconfirmed" | "unverifiable",
  env: NodeJS.ProcessEnv = process.env,
) {
  const namespace = GatewayProcessNamespaceSchema.safeParse(holder.processNamespace).data;
  const heartbeatAt = (lockPath ? readLockHeartbeat(lockPath) : undefined) ?? holder.heartbeatAt;
  const ageMs = heartbeatAt === undefined ? undefined : Date.now() - heartbeatAt;
  const location = `${namespace?.host ?? holder.host ?? "unknown host"}${namespace?.platform === "linux" ? `/pid-ns ${namespace.pidNsInode}` : ""}`;
  const action =
    localState === "live"
      ? `The holder ${holder.pid} is alive on this host, stop it first`
      : localState === "unknown"
        ? "Stop the holder before retrying"
        : localState === "unconfirmed"
          ? `OpenClaw cannot confirm that PID ${holder.pid} is still the holder. ${describeUnconfirmedHolderRecovery(env)}`
          : localState === "unverifiable"
            ? "Confirm that no Gateway using this state runs on this host or in a container sharing it"
            : "Run this command inside the Gateway container or with a shared PID namespace";
  return `holder ${holder.pid ?? "unknown"} at ${location}, last renewed ${ageMs === undefined ? "at an unknown time" : `${Math.max(0, Math.floor(ageMs / 1000))} s ago`}. ${action}.`;
}

export class GatewayLockNamespaceError extends Error {
  readonly heartbeatAgeMs?: number;
  readonly legacyLock: boolean;

  constructor(holder: GatewayLockHolder, lockPath?: string) {
    const legacyLock = process.platform === "linux" && holder.processNamespace === undefined;
    super(
      `cannot verify Gateway ownership from this process${lockPath ? ` at ${lockPath}` : ""}. ${
        legacyLock
          ? `Legacy holder ${holder.pid ?? "unknown"} has no PID namespace evidence. It may already have stopped. Independently verify that no Gateway using this state is running on this host or in any sharing container. If the lock remains, use a current OpenClaw CLI with the same state and profile. Run \`openclaw gateway recover-lock --json\`, then \`openclaw gateway recover-lock --confirm <confirmation> --json\` with the returned confirmation. Retry the original command afterward.`
          : describeGatewayLockHolder(holder, lockPath)
      }`,
    );
    this.name = "GatewayLockNamespaceError";
    this.legacyLock = legacyLock;
    const owner = GatewayProcessNamespaceSchema.safeParse(holder.processNamespace).data;
    if (isForeignLinuxNamespace(owner, readGatewayLockProcessNamespace())) {
      const heartbeatAt = lockPath ? readLockHeartbeat(lockPath) : holder.heartbeatAt;
      if (heartbeatAt !== undefined) {
        this.heartbeatAgeMs = Math.max(0, Date.now() - heartbeatAt);
      }
    }
  }
}

export function classifyGatewayOwnerProcessNamespace(
  value: unknown,
  options: {
    ownerHost?: string;
    machineIdentity?: unknown;
    readGatewayHeartbeat?: () => number | undefined;
  } = {},
): "same" | "dead" | "unknown" {
  const owner = GatewayProcessNamespaceSchema.safeParse(value).data;
  if (!owner || (options.ownerHost !== undefined && options.ownerHost !== owner.host)) {
    return "unknown";
  }
  const current = readGatewayLockProcessNamespace();
  if (!current) {
    return "unknown";
  }
  if (owner.platform !== current.platform) {
    return "unknown";
  }
  if (
    options.readGatewayHeartbeat &&
    owner.platform === "linux" &&
    current.platform === "linux" &&
    isTruthyEnvValue(process.env.OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF) &&
    (owner.identity !== current.identity || isForeignLinuxNamespace(owner, current))
  ) {
    return "unknown";
  }
  if (options.readGatewayHeartbeat && isForeignLinuxNamespace(owner, current)) {
    if (
      owner.host === current.host &&
      /^[a-f0-9]{12}$/u.test(current.host) &&
      isContainerEnvironment()
    ) {
      return "dead";
    }
    const heartbeatAt = options.readGatewayHeartbeat();
    if (heartbeatAt !== undefined && Date.now() - heartbeatAt > GATEWAY_OWNER_HEARTBEAT_STALE_MS) {
      return "dead";
    }
  }
  if (owner.platform === "darwin" && options.machineIdentity !== undefined) {
    const machine = MachineIdentitySchema.safeParse(options.machineIdentity).data;
    const currentMachine = readProcessMachineIdentity();
    if (machine && currentMachine) {
      if (machine !== currentMachine) {
        return "unknown";
      }
      if (owner.identity !== current.identity) {
        return "dead";
      }
    }
  }
  const sameKernelBoot =
    owner.identity === current.identity &&
    ((owner.platform === "darwin" && current.platform === "darwin") ||
      (owner.platform === "linux" &&
        current.platform === "linux" &&
        owner.pidNsInode === current.pidNsInode));
  if (owner.host !== current.host && !sameKernelBoot) {
    return "unknown";
  }
  if (owner.platform === "win32") {
    return "same";
  }
  if (owner.identity !== current.identity) {
    return "dead";
  }
  if (
    owner.platform !== "linux" ||
    (current.platform === "linux" && owner.pidNsInode === current.pidNsInode)
  ) {
    return "same";
  }
  return "unknown";
}

export const LockPayloadSchema = z.object({
  pid: z.number(),
  ownerId: z.string().min(1).optional(),
  stateOwnerKind: z.literal("schema").optional(),
  cronOwnerProjection: z.literal("dynamic-default-v1").optional(),
  createdAt: z.string(),
  startupPhase: z.literal("starting").optional(),
  configPath: z.string(),
  port: z.number().int().min(1).max(65_535).optional(),
  role: z
    .enum(["gateway", "agent-embedded", "skill-workshop-apply", "sqlite-maintenance"])
    .optional(),
  stateDir: z.string().optional(),
  startTime: z.number().optional(),
  parentPid: z.number().int().positive().optional(),
  parentStartTime: z.number().optional(),
  processNamespace: GatewayProcessNamespaceSchema.nullable().optional(),
  pidNsInitStartTicks: z.number().int().nonnegative().optional(),
  machineIdentity: MachineIdentitySchema.nullable().optional(),
});

export type LockPayload = z.infer<typeof LockPayloadSchema>;
export type GatewayLockIdentity = {
  pid: number;
  stateDir?: string;
  ownerId?: string;
  cronOwnerProjection?: "dynamic-default-v1";
  createdAt: string;
  port: number;
  startTime?: number;
};

export function isSameGatewayLockIdentity(
  previous: GatewayLockIdentity,
  current: GatewayLockIdentity,
): boolean {
  if (previous.ownerId && current.ownerId) {
    return previous.ownerId === current.ownerId;
  }
  return (
    previous.pid === current.pid &&
    previous.createdAt === current.createdAt &&
    previous.startTime === current.startTime
  );
}

export type GatewayLockRole = NonNullable<LockPayload["role"]>;

export function isGatewayMaintenanceParentStale(owner: LockPayload | null): boolean {
  return (
    owner?.role === "sqlite-maintenance" &&
    owner.parentPid !== undefined &&
    ((owner.pid === process.pid && process.ppid !== owner.parentPid) ||
      isLockOwnerDefinitelyStale({
        payload: { pid: owner.parentPid, starttime: owner.parentStartTime },
      }))
  );
}

export function parseGatewayLockPayload(raw: string): LockPayload | null {
  return safeParseJsonWithSchema(LockPayloadSchema, raw);
}
