/** Imports this install's release launcher and returns true when this tree should not run itself. */
export function forwardToReleaseLauncher(rootUrl: URL): Promise<boolean>;

/** A named profile, and the launcher in its state directory when reading its marker. */
export type LauncherProfile = { name: string; launcher?: () => string };

/** The package and Git marker of a profile. A tree without the profile module has one for all. */
export function releaseLauncherMarkers(
  root: string,
  profile?: LauncherProfile | null,
): [string, string];
