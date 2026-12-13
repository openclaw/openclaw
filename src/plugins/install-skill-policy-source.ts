import type { InstallPolicyOrigin, InstallPolicySource } from "../security/install-policy.js";

export function resolveSkillInstallPolicySource(
  origin: InstallPolicyOrigin | undefined,
  mutableGit: boolean,
): InstallPolicySource {
  switch (origin?.type) {
    case "clawhub":
      return { kind: "clawhub", authority: "openclaw", mutable: false, network: true };
    case "git":
      return {
        kind: "git",
        authority: "third-party",
        mutable: mutableGit,
        network: true,
      };
    case "path":
      return { kind: "local-path", authority: "user", mutable: true, network: false };
    case "upload":
      return { kind: "upload", authority: "user", mutable: false, network: false };
    case "openclaw-bundled":
      return { kind: "bundled", authority: "openclaw", mutable: false, network: false };
    case "openclaw-managed":
      return { kind: "managed", authority: "user", mutable: true, network: false };
    case "openclaw-extra":
      return { kind: "local-path", authority: "user", mutable: true, network: false };
    default:
      return { kind: "workspace", authority: "user", mutable: true, network: false };
  }
}
