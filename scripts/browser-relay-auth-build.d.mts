import type { RelayAuthRelease } from "../extensions/browser/scripts/relay-auth-release.mjs";
import type { QualificationInputs } from "./release-qualification-admission.mjs";
export function qualifyBrowserRelayAuthBuild(params: {
  planLockJson: string;
  descriptor: unknown;
  inputs: QualificationInputs;
  qualificationSha: string;
  workflowRef: string;
  candidateSha: string;
  runGh?: (args: string[]) => string;
  downloadArchive?: (args: string[]) => Uint8Array;
  now?: number;
}): RelayAuthRelease;
export function resolveBrowserRelayAuthBuild(
  env?: NodeJS.ProcessEnv,
  repoRoot?: string,
): RelayAuthRelease;
