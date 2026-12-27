import type { OwnerAndDaclResult, WindowsAccessControlEntry } from "@openclaw/fs-safe/permissions";

const WINDOWS_SYNCHRONIZE_RIGHT = 0x100000;
const WINDOWS_DELETE_SELF_RIGHT = 0x010000;
const WINDOWS_STAGING_REPLACEMENT_RIGHTS_MASK =
  0x000040 | 0x010000 | 0x040000 | 0x080000 | 0x02000000 | 0x10000000;
const WINDOWS_TRUSTED_OWNER_SIDS = new Set([
  "S-1-5-18",
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
]);
const WINDOWS_TRUSTED_ACCESS_SIDS = new Set([...WINDOWS_TRUSTED_OWNER_SIDS, "S-1-3-0"]);
const WINDOWS_FILE_RIGHTS = [
  [0x000001, "RD"],
  [0x000002, "WD"],
  [0x000004, "AD"],
  [0x000008, "REA"],
  [0x000010, "WEA"],
  [0x000020, "X"],
  [0x000040, "DC"],
  [0x000080, "RA"],
  [0x000100, "WA"],
  [0x010000, "D"],
  [0x020000, "RC"],
  [0x040000, "WDAC"],
  [0x080000, "WO"],
  [0x100000, "S"],
  [0x02000000, "MA"],
  [0x10000000, "GA"],
  [0x20000000, "GE"],
  [0x40000000, "GW"],
  [0x80000000, "GR"],
] as const;
const WINDOWS_KNOWN_FILE_RIGHTS_MASK = WINDOWS_FILE_RIGHTS.reduce(
  (mask, [right]) => mask | right,
  0,
);

export function assertTrustedWindowsStagingAcl(
  pathname: string,
  requirePrivate: boolean,
  security: OwnerAndDaclResult,
): void {
  if (
    security.status !== "supported" ||
    !security.isLocal ||
    !security.daclPresent ||
    !security.complete
  ) {
    throw new Error(`Unable to verify private Windows ACL for SQLite staging: ${pathname}`);
  }
  const pathRole = requirePrivate ? "repository root" : "ancestor";
  const currentUserSid = security.currentUserSid.toUpperCase();
  const ownerSid = security.ownerSid.toUpperCase();
  if (ownerSid !== currentUserSid && !WINDOWS_TRUSTED_OWNER_SIDS.has(ownerSid)) {
    throw new Error(
      `Windows SQLite staging ${pathRole} is owned by an untrusted principal: ` +
        `path=${pathname} principal=${ownerSid}. ` +
        "Choose a local directory owned only by the current user or a trusted OS principal.",
    );
  }
  const allowedEntries = security.aces.filter((entry) => entry.aceType === "allow");
  if (allowedEntries.length === 0) {
    throw new Error(`Unable to verify private Windows ACL for SQLite staging: ${pathname}`);
  }
  let unsafeMask = requirePrivate
    ? ~WINDOWS_SYNCHRONIZE_RIGHT
    : WINDOWS_STAGING_REPLACEMENT_RIGHTS_MASK | ~WINDOWS_KNOWN_FILE_RIGHTS_MASK;
  if (!requirePrivate && security.isVolumeRoot === true) {
    unsafeMask &= ~WINDOWS_DELETE_SELF_RIGHT;
  }
  const unsafeEntry = allowedEntries.find((entry) => {
    const sid = entry.sid.toUpperCase();
    return (
      sid !== currentUserSid &&
      !WINDOWS_TRUSTED_ACCESS_SIDS.has(sid) &&
      (requirePrivate || !entry.flags.inheritOnly) &&
      (entry.mask & unsafeMask) !== 0
    );
  });
  if (unsafeEntry) {
    throw new Error(
      `Windows ACL permits untrusted SQLite staging access on ${pathRole}: ` +
        `path=${pathname} principal=${unsafeEntry.sid.toUpperCase()} rights=${formatWindowsSecurityRights(unsafeEntry)}. ` +
        "Remove the untrusted grant or choose a private local directory; do not use a shared or synced root.",
    );
  }
}

function formatWindowsSecurityRights(entry: WindowsAccessControlEntry): string {
  const rights: string[] = WINDOWS_FILE_RIGHTS.filter(([right]) => (entry.mask & right) !== 0).map(
    ([, name]) => name,
  );
  if ((entry.mask & ~WINDOWS_KNOWN_FILE_RIGHTS_MASK) !== 0) {
    rights.push("UNKNOWN");
  }
  const rawFlags = [
    entry.flags.objectInherit ? "(OI)" : "",
    entry.flags.containerInherit ? "(CI)" : "",
    entry.flags.noPropagateInherit ? "(NP)" : "",
    entry.flags.inheritOnly ? "(IO)" : "",
  ].join("");
  return `${rawFlags}(${rights.join(",")})`;
}
