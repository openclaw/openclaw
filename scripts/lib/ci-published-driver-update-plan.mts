import { matchesGlob } from "node:path";

const PUBLISHED_DRIVER_UPDATE_INPUTS = [
  "src/infra/update-*",
  "src/cli/update-cli/**",
  "src/cli/runtime-cleanup-scope.ts",
  "src/cli/runtime-cleanup.ts",
  "src/cli/startup-trace.ts",
  "src/gateway/server-startup-trace.ts",
] as const;

const SHELL_INSTALLER_INPUTS = [
  ".github/workflows/ci-published-driver-update.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/openclaw-cross-os-release-checks-reusable.yml",
  "scripts/e2e/install-cli-stopped-systemd.sh",
  "scripts/install-policy.sh",
  "scripts/install.sh",
  "scripts/lib/standalone-installers.mjs",
  "src/cli/daemon-cli/**",
  "src/commands/doctor-gateway*",
  "src/daemon/**",
  "src/update/git-reinstall.ts",
] as const;

export function shouldRunPublishedDriverUpdate(
  changedPaths: readonly string[] | null,
  workflowEventName = "",
): boolean {
  if (workflowEventName === "pull_request") {
    return (
      changedPaths?.some((changedPath) => {
        const normalizedPath = changedPath.replaceAll("\\", "/");
        return SHELL_INSTALLER_INPUTS.some((pattern) => matchesGlob(normalizedPath, pattern));
      }) ?? false
    );
  }
  // An unavailable diff must retain the cross-version boundary proof.
  if (!changedPaths?.length) {
    return true;
  }
  return changedPaths.some((changedPath) => {
    const normalizedPath = changedPath.replaceAll("\\", "/");
    return (
      !normalizedPath.trim() ||
      PUBLISHED_DRIVER_UPDATE_INPUTS.some((pattern) => matchesGlob(normalizedPath, pattern))
    );
  });
}
