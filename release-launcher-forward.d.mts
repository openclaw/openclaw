/** Imports this install's release launcher and returns true when this tree should not run itself. */
export function forwardToReleaseLauncher(rootUrl: URL): Promise<boolean>;
/** Whether this process may forward through the original and canonical launcher paths. */
export function isReleaseLauncherPathEligible(launcher: string, canonical: string): boolean;
