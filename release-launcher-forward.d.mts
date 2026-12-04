/** Consumes the single-hop release-launcher loop guard so child processes forward normally. */
export function clearReleaseLauncherForwardGuard(env?: NodeJS.ProcessEnv): boolean;
/** Imports this install's release launcher and returns true when this tree should not run itself. */
export function forwardToReleaseLauncher(rootUrl: URL): Promise<boolean>;
