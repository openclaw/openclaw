import { requireGitUpdateIdentity, resolveUpdateInstallKind } from "../infra/update-check.js";
import type { UpdateInstallKind } from "../infra/update-install-kind.js";
import { VERSION } from "../version.js";
import { readGitUpdateInstallation } from "./installation-identity.js";

/** Read serving facts without replacing the invoking installation's admission identity. */
export async function readUpdateChannelContext(params: {
  root: string;
  admittedInstallKind?: UpdateInstallKind;
  fallback?: { root: string; version: string | null };
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}) {
  const installKind = await resolveUpdateInstallKind(params.root, { timeoutMs: params.timeoutMs });
  if (params.admittedInstallKind === "git") {
    requireGitUpdateIdentity({ installKind });
  }
  const installation =
    installKind === "git" ? await readGitUpdateInstallation(params.root, params.env) : undefined;
  return {
    installKind,
    installation,
    root: installation?.root ?? params.fallback?.root ?? params.root,
    currentVersion: installation
      ? installation.version
      : params.fallback
        ? params.fallback.version
        : VERSION,
  };
}
