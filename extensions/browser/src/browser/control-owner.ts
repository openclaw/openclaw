let current: object | null = null;

export function setBrowserControlOwner(owner: object | null): void {
  current = owner;
}

export function getBrowserControlOwner(): object | null {
  return current;
}
