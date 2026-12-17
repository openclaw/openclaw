export const DEVICE_PAIRING_JOIN_CODE_BYTES = 16;

const DEVICE_PAIRING_JOIN_CODE_RE = /^[A-Za-z0-9_-]{22}$/u;

export function isDevicePairingJoinCode(value: string): boolean {
  return DEVICE_PAIRING_JOIN_CODE_RE.test(value);
}

export async function parseDevicePairingJoinRequestPath(
  pathname: string,
  isAdvertisedContextPath: (contextPath: string) => boolean | Promise<boolean>,
): Promise<string | null> {
  const bare = pathname.endsWith("/j");
  const markerIndex = bare ? pathname.length - 2 : pathname.lastIndexOf("/j/");
  if (markerIndex < 0) {
    return null;
  }
  const shortcode = bare ? "" : pathname.slice(markerIndex + 3);
  if (shortcode && !isDevicePairingJoinCode(shortcode)) {
    return null;
  }
  return (await isAdvertisedContextPath(pathname.slice(0, markerIndex))) ? shortcode : null;
}
