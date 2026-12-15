import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { listProcesses } from "@openclaw/proc-safe/inspect";
import { PinnedProcess } from "@openclaw/proc-safe/windows-job";

export function readWindowsProcessCensus(timeoutMs: number) {
  return listProcesses({ timeoutMs, includeCommand: true }).flatMap(
    ({ pid, owner, identity, command }) => {
      if (pid === 0 || pid === 4 || identity?.exited) {
        return [];
      }
      let executable = command?.executable;
      if (!command && identity) {
        try {
          using pinned = PinnedProcess.open(pid, {
            access: "observe",
            expect: { startTimeMicros: identity.startTimeMicros },
          });
          executable = pinned?.imagePath;
        } catch {}
      }
      let accessDenied: true | undefined;
      if (owner === "unknown" && !identity && !command) {
        try {
          readProcessIdentity(pid);
        } catch (error) {
          if (error instanceof ProcSafeError && error.code === "access-denied") {
            accessDenied = true;
          }
        }
      }
      return [
        {
          pid,
          ...(identity
            ? {
                parentPid: identity.parentPid,
                startIdentity: String(Math.floor(identity.startTimeMicros / 1000)),
              }
            : {}),
          ...(command?.commandLine === undefined ? {} : { commandLine: command.commandLine }),
          ...(executable ? { executable } : {}),
          ...(command?.cwd === undefined ? {} : { cwd: command.cwd }),
          ...(owner === "different" ? { foreignOwner: true as const } : {}),
          ...(accessDenied ? { accessDenied } : {}),
        },
      ];
    },
  );
}
