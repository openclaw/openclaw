import type {
  EnvironmentSummary,
  WorkerEnvironmentProfileSummary,
  WorkerExecutionMode,
  WorkerMachineOption,
} from "../../../../packages/gateway-protocol/src/schema/environments.ts";
import type { WorktreesBranchesResult } from "../../../../packages/gateway-protocol/src/schema/worktrees.ts";

type DraftBranches = Omit<WorktreesBranchesResult, "repositoryStatus"> & {
  repoRoot: string;
};

export type DraftRepositoryState =
  | { kind: "idle" }
  | { kind: "pending-clone"; cloneUrl: string }
  | { kind: "pending-project"; projectId: string }
  | { kind: "checking"; repoRoot: string }
  | ({ kind: "git" } & DraftBranches)
  | { kind: "direct"; repoRoot: string }
  | { kind: "unavailable"; repoRoot: string }
  | { kind: "forbidden"; repoRoot: string; missingScope?: string };

export type DraftCloudProfile = Omit<WorkerEnvironmentProfileSummary, "executionModes"> & {
  executionModes?: readonly WorkerExecutionMode[];
};

export type DraftEnvironment = EnvironmentSummary;

export function draftCloudProfileSupportsExecutionMode(
  profile: DraftCloudProfile,
  executionMode: WorkerExecutionMode,
): boolean {
  return profile.executionModes?.includes(executionMode) === true;
}

export function defaultCloudOs(profile: DraftCloudProfile): string {
  const enabled = profile.operatingSystems?.filter((os) => !os.disabledReason);
  return (
    enabled?.find((os) => os.default)?.id ??
    enabled?.[0]?.id ??
    profile.machines?.find((machine) => machine.os)?.os ??
    ""
  );
}

export function cloudMachinesForOs(profile: DraftCloudProfile, os: string): WorkerMachineOption[] {
  return (profile.machines ?? []).filter((machine) => !machine.os || machine.os === os);
}

export function defaultCloudMachine(
  profile: DraftCloudProfile,
  os = defaultCloudOs(profile),
): WorkerMachineOption | undefined {
  const machines = cloudMachinesForOs(profile, os);
  return (
    machines.find((machine) => machine.default) ??
    machines.find((machine) =>
      machines.every(
        (other) =>
          machine.cpu !== undefined &&
          machine.memoryGb !== undefined &&
          other.cpu !== undefined &&
          other.memoryGb !== undefined &&
          machine.cpu <= other.cpu &&
          machine.memoryGb <= other.memoryGb,
      ),
    ) ??
    machines[0]
  );
}
