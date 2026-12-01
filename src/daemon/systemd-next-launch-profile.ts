import path from "node:path";
import { execFileUtf8 } from "./exec-file.js";
import {
  type createSystemdRuntimePropertyReader,
  readSystemdRuntimeManagerVersion,
} from "./systemd-service-account-command.js";

const SERVICE = "org.freedesktop.systemd1.Service";
const EX = "a(sasasttttuii)";
const unavailable = () =>
  new Error(
    "Cannot verify the configured service's next-start filesystem and execution settings. Update manually as the deployment owner. The package was not changed.",
  );
const liveUnavailable = () =>
  new Error(
    "Cannot verify the configured read-only runtime bind from an authenticated launcher. Update manually as the deployment owner. The package was not changed.",
  );

// Compare empty/default wire values without returning private settings to the caller.
// Nothing sets a property or reads the running process. One Service call, not GetAll.
const match = (wire: string, names: string) =>
  Object.fromEntries(names.split(" ").map((name) => [name, "=" + wire]));
const common = {
  ...match(
    's ""',
    "RootDirectory RootImage Group NetworkNamespacePath IPCNamespacePath LogNamespace PAMName",
  ),
  ...match('s "no"', "ProtectSystem ProtectHome"),
  ProtectProc: '=s "default"',
  ProcSubset: '=s "all"',
  ...match(
    "b false",
    "DynamicUser PrivateDevices PrivateUsers PrivateMounts PrivateNetwork PrivateIPC MountAPIVFS ProtectKernelTunables ProtectKernelModules ProtectKernelLogs ProtectControlGroups ProtectHostname ProtectClock PermissionsStartOnly RootDirectoryStartOnly NoNewPrivileges MemoryDenyWriteExecute RestrictSUIDSGID",
  ),
  ...match(
    "as 0",
    "SupplementaryGroups ReadWritePaths ReadOnlyPaths InaccessiblePaths ExecPaths NoExecPaths ExtensionDirectories RuntimeDirectory StateDirectory CacheDirectory LogsDirectory ConfigurationDirectory SystemCallArchitectures",
  ),
  ...match('(bs) false ""', "AppArmorProfile SELinuxContext SmackProcessLabel"),
  ...match("(bas) false 0", "SystemCallFilter RestrictFileSystems"),
  ...match("a(ss) 0", "TemporaryFileSystem LoadCredential LoadCredentialEncrypted"),
  ...match("a(say) 0", "SetCredential SetCredentialEncrypted"),
  ...match(EX + " 0", "ExecConditionEx ExecStartPostEx ExecStopEx ExecStopPostEx"),
  MountImages: "=a(ssba(ss)) 0",
  ExtensionImages: "=a(sba(ss)) 0",
  BindPaths: "=a(ssbt) 0",
  RestrictNamespaces: "=t 18446744073709551615",
  AmbientCapabilities: "=t 0",
  SecureBits: "=i 0",
  Type: '=s "simple"',
};
function versionDefaults(version: number) {
  return {
    ...(version >= 254 && {
      RootEphemeral: "=b false",
      ...(version < 257 && { ImportCredential: "=as 0" }),
    }),
    ...(version >= 257 && { PrivatePIDs: '=s "no"', ImportCredentialEx: "=a(ss) 0" }),
    ...(version >= 258 && { PrivateBPF: '=s "no"', DelegateNamespaces: "=t 18446744073709551615" }),
    ...(version >= 259 && { UserNamespacePath: '=s ""' }),
  };
}

type Reader = ReturnType<typeof createSystemdRuntimePropertyReader>;
type Identity = { uid: string; gid: string; name: string; groupName: string };
type Profile = Identity &
  (
    | { kind: "shared" }
    | { kind: "private-tmp"; unitName: string; bindLogSockets: boolean; version: number }
    | {
        kind: "verified-live";
        pid: number;
        cgroup: string;
        source: string;
      }
  );

export async function readSystemdNextLaunchProfile(
  params: {
    unitPath: string;
    account: string;
    executable: string;
    programArguments: readonly string[];
    verifyNoopPreStart?: (identity: Identity, executable: string) => Promise<boolean>;
  },
  read: Reader,
): Promise<Profile> {
  let requiresLive = false;
  try {
    const version = await readSystemdRuntimeManagerVersion(read);
    if (version < 252 || version > 259) {
      throw unavailable();
    }
    const [unitName] = await read(params.unitPath, "org.freedesktop.systemd1.Unit", {
      Id: "s",
      Transient: "=b false",
      LoadState: '=s "loaded"',
      NeedDaemonReload: "=b false",
      JoinsNamespaceOf: "=as 0",
      ActiveState: '=s "active"',
      SubState: '=s "running"',
    });
    if (
      typeof unitName !== "string" ||
      unitName.length > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.@-]*[.]service$/u.test(unitName)
    ) {
      throw unavailable();
    }
    const [user, priv, binds, start, pre, propagation, input, output, error, bindLogs] = await read(
      params.unitPath,
      SERVICE,
      {
        User: "s",
        ...(version >= 257 ? { PrivateTmpEx: "s" } : { PrivateTmp: "b" }),
        BindReadOnlyPaths: "a(ssbt)",
        ExecStartEx: EX,
        ExecStartPreEx: EX,
        MountFlags: "t",
        StandardInput: "s",
        StandardOutput: "s",
        StandardError: "s",
        ...(version >= 257 && { BindLogSockets: "b" }),
        ...common,
        ...versionDefaults(version),
      },
    );
    const privateTmp = version >= 257 ? priv === "connected" : priv === true;
    if (
      !(privateTmp || priv === (version >= 257 ? "no" : false)) ||
      (version >= 257 && typeof bindLogs !== "boolean") ||
      (propagation !== 0 && propagation !== 1048576) ||
      input !== "null" ||
      typeof output !== "string" ||
      !["journal", "null", "inherit"].includes(output) ||
      typeof error !== "string" ||
      !["journal", "null", "inherit"].includes(error) ||
      !Array.isArray(binds) ||
      binds.length > 1 ||
      !Array.isArray(start) ||
      start.length !== 1 ||
      !Array.isArray(pre) ||
      pre.length > 1
    ) {
      throw unavailable();
    }
    const direct = (
      row: unknown,
      executable: string,
      argv: readonly string[],
    ): row is unknown[] => {
      if (
        !Array.isArray(row) ||
        row.length !== 10 ||
        row[0] !== executable ||
        !path.isAbsolute(executable)
      ) {
        return false;
      }
      const args: unknown = row[1];
      const flags: unknown = row[2];
      return (
        Array.isArray(args) &&
        args[0] === executable &&
        args.length === argv.length &&
        argv.every((arg, i) => args[i] === arg && !arg.includes("$")) &&
        Array.isArray(flags) &&
        flags.length === 0
      );
    };
    const command: unknown = start[0];
    const before: unknown = pre[0];
    const beforePath: unknown = Array.isArray(before) ? before[0] : undefined;
    const beforeArgs: unknown = Array.isArray(before) ? before[1] : undefined;
    if (
      !direct(command, params.executable, params.programArguments) ||
      typeof user !== "string" ||
      !user ||
      !params.account ||
      params.account.startsWith("-")
    ) {
      throw unavailable();
    }
    const passwd = await execFileUtf8("/usr/bin/getent", ["--", "passwd", params.account], {
      timeout: 1000,
    });
    const fields = passwd.stdout.trimEnd().split(":");
    const [name, , uid, gid] = fields;
    const positiveId = (s: string | undefined): s is string =>
      s !== undefined && /^[1-9][0-9]{0,9}$/u.test(s) && Number(s) < 0xffffffff;
    if (
      passwd.code !== 0 ||
      passwd.termination !== "exit" ||
      fields.length !== 7 ||
      !name ||
      name !== params.account ||
      !positiveId(uid) ||
      !positiveId(gid) ||
      (user !== name && user !== uid)
    ) {
      throw unavailable();
    }
    const groups = await execFileUtf8("/usr/bin/id", ["-G", "--", name], { timeout: 1000 });
    if (
      groups.code !== 0 ||
      groups.termination !== "exit" ||
      !groups.stdout
        .trim()
        .split(/\s+/u)
        .every((id) => id === gid)
    ) {
      throw unavailable();
    }
    const group = await execFileUtf8("/usr/bin/id", ["-gn", "--", name], { timeout: 1000 });
    const groupName = group.stdout.trim();
    if (group.code !== 0 || !/^[a-zA-Z_][a-zA-Z0-9_.-]*[$]?$/u.test(groupName)) {
      throw unavailable();
    }
    const record = await execFileUtf8("/usr/bin/getent", ["group", groupName], { timeout: 1000 });
    if (record.code !== 0 || record.stdout.split(":")[2] !== gid) {
      throw unavailable();
    }
    const identity = { name, uid, gid, groupName };
    if (pre.length) {
      if (
        typeof beforePath !== "string" ||
        !Array.isArray(beforeArgs) ||
        !beforeArgs.every((arg): arg is string => typeof arg === "string") ||
        !direct(before, beforePath, beforeArgs) ||
        !(
          (["/bin/true", "/usr/bin/true"].includes(beforePath) && beforeArgs.length === 1) ||
          (["/bin/sleep", "/usr/bin/sleep"].includes(beforePath) &&
            beforeArgs.length === 2 &&
            /^[0-9]+(?:[.][0-9]+)?$/u.test(beforeArgs[1] ?? ""))
        ) ||
        !(await params.verifyNoopPreStart?.(identity, beforePath))
      ) {
        throw unavailable();
      }
    }
    const bindLogSockets = version >= 257 && bindLogs === true;
    if (!binds.length) {
      if (privateTmp) {
        return { ...identity, kind: "private-tmp", unitName, bindLogSockets, version };
      }
      if (bindLogSockets) {
        throw unavailable();
      }
      return { ...identity, kind: "shared" };
    }
    requiresLive = true;
    const binding: unknown = binds[0];
    if (
      privateTmp ||
      !Array.isArray(binding) ||
      binding.length !== 4 ||
      typeof binding[0] !== "string" ||
      !path.isAbsolute(binding[0]) ||
      binding[1] !== params.executable ||
      binding[2] !== false ||
      (binding[3] !== 0 && binding[3] !== 16384)
    ) {
      throw liveUnavailable();
    }
    const actual = command[7];
    if (
      typeof actual !== "number" ||
      !Number.isSafeInteger(actual) ||
      (actual === 0 && version < 256)
    ) {
      throw liveUnavailable();
    }
    const [pid, cgroup, assigned, handoff] = await read(params.unitPath, SERVICE, {
      MainPID: "u",
      ControlGroup: "s",
      ...(actual === 0 && { ExecMainPID: "u", ExecMainHandoffTimestampMonotonic: "t" }),
    });
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid < 2 ||
      typeof cgroup !== "string" ||
      !cgroup.startsWith("/") ||
      (actual === 0
        ? assigned !== pid || typeof handoff !== "number" || !(handoff > 0)
        : actual !== pid)
    ) {
      throw liveUnavailable();
    }
    // The positive manager witness authorizes the existing pinned proc/root/mount/source/image checks, not the probe by itself.
    return { ...identity, kind: "verified-live", pid, cgroup, source: binding[0] };
  } catch {
    throw requiresLive ? liveUnavailable() : unavailable();
  }
}
