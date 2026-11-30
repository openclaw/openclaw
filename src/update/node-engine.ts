import { satisfies } from "semver";
import { parseNodeReleaseVersion } from "../../node-version.mjs";

export function satisfiesTargetNodeEngine(version: string, engine: string): boolean {
  return (
    parseNodeReleaseVersion(version) !== null &&
    satisfies(version, engine, { includePrerelease: true })
  );
}
