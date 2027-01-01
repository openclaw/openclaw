/** Imports this install's release launcher and returns true when this tree should not run itself. */
export function forwardToReleaseLauncher(
  rootUrl: URL,
  beforeProfileLaunch?: () => Promise<boolean>,
): Promise<boolean>;
