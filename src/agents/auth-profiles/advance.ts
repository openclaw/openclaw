export async function advanceAuthProfileCandidate<Candidate>(params: {
  candidates: readonly Candidate[];
  state: { profileIndex: number };
  isAvailable(profileId: Candidate, index: number): boolean;
  tryPrepare(profileId: Candidate, index: number): Promise<boolean>;
}): Promise<boolean> {
  const count = params.candidates.length;
  const current = params.state.profileIndex;
  // A consumed list stays consumed: profileIndex === count is the exhaustion marker
  // set below, and re-walking it would let a failing run cycle forever.
  if (current >= count) {
    return false;
  }
  // Walk every candidate except the current one: later profiles first, then wrap to
  // earlier profiles whose cooldown has expired. Availability is the only gate, so a
  // profile that is still cooling down is skipped by isAvailable.
  for (let offset = 1; offset <= count; offset += 1) {
    const index = (current + offset) % count;
    if (index === current) {
      continue;
    }
    const candidate = params.candidates[index];
    if (candidate === undefined) {
      continue;
    }
    // Exhaustion must not depend on credential-health bookkeeping succeeding.
    params.state.profileIndex = index;
    if (params.isAvailable(candidate, index) && (await params.tryPrepare(candidate, index))) {
      return true;
    }
  }
  params.state.profileIndex = count;
  return false;
}
