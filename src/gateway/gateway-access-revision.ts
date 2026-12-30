import { readUserProfileAliasRevision } from "../state/user-profile-events.js";

let revision = 0;

export function bumpGatewayAccessRevision(): void {
  revision += 1;
}

export function readGatewayAccessRevision(): number {
  return revision + readUserProfileAliasRevision();
}
