type ControlOwner = { profiles: Map<string, object> };

let current: ControlOwner | null = null;

export function setBrowserControlOwner(owner: ControlOwner | null): void {
  current = owner;
}

export function getBrowserControlOwner(): object | null {
  return current;
}

export function getBrowserProfileOwner(profile: string | undefined): object | null {
  if (!current || !profile) {
    return null;
  }
  const exact = current.profiles.get(profile);
  if (exact) {
    return exact;
  }
  for (const [name, runtime] of current.profiles) {
    if (name.toLowerCase() === profile.toLowerCase()) {
      return runtime;
    }
  }
  return null;
}
