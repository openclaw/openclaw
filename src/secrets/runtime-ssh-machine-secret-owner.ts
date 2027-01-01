const PREFIX = "ssh-machine:";

export function runtimeSshMachineSecretOwnerId(name: string): string {
  return `${PREFIX}${name}`;
}

export function isRuntimeSshMachineSecretOwner(owner: {
  ownerKind: string;
  ownerId: string;
}): boolean {
  return owner.ownerKind === "capability" && owner.ownerId.startsWith(PREFIX);
}
