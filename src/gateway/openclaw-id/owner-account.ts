let resolver: (() => string | undefined) | undefined;

export function setOpenClawIdOwnerAccountResolver(next: (() => string | undefined) | undefined) {
  resolver = next;
}

export function resolveOpenClawIdOwnerAccount(): string | undefined {
  return resolver?.();
}

export async function resolveOpenClawIdOwnerProfile(): Promise<{
  profileId: string;
  updatedAt: number;
} | null> {
  const accountId = resolveOpenClawIdOwnerAccount();
  if (!accountId) {
    return null;
  }
  const { readOpenClawIdLinkedProfile } = await import("../../state/user-profile-openclaw-id.js");
  return await readOpenClawIdLinkedProfile(accountId);
}
