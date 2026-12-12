import {
  AVATAR_MAX_BYTES,
  AVATAR_MAX_DATA_URL_CHARS,
  isRenderableAvatarImageDataUrl,
} from "../shared/avatar-limits.js";
import { isSupportedLocalAvatarExtension } from "../shared/avatar-policy.js";

export {
  isExactSemVer,
  hasFiveCronFields,
  isTemplateMcpEndpoint,
  isTemplatePackageManagerArtifactPinned,
} from "../../scripts/lib/template-portability.mjs";

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const WINDOWS_INVALID_PATH_CHARS = /[<>:"|?*]/;
const WINDOWS_RESERVED_PATH_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const BASE64_PAYLOAD_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isCanonicalClawHubPackageName(value: string): boolean {
  return PACKAGE_NAME_PATTERN.test(value);
}

/** Templates install by `@publisher/slug`, like skills; creator-published packages keep an unscoped stored name. */
export function clawHubTemplateRef(packageName: string, ownerHandle: string | undefined): string {
  return packageName.startsWith("@") || !ownerHandle
    ? packageName
    : `@${ownerHandle}/${packageName}`;
}

export function isSafeTemplateRelativePath(value: string): boolean {
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return false;
  }
  return normalized
    .split("/")
    .every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        !WINDOWS_INVALID_PATH_CHARS.test(segment) &&
        !Array.from(segment).some((character) => character.charCodeAt(0) <= 0x1f) &&
        !segment.endsWith(".") &&
        !segment.endsWith(" ") &&
        !WINDOWS_RESERVED_PATH_SEGMENT.test(segment),
    );
}

export function portableTemplatePathKey(value: string): string {
  return value.replaceAll("\\", "/").normalize("NFC").toLowerCase();
}

export function conflictsWithTemplatePath(targets: Set<string>, candidate: string): boolean {
  for (const target of targets) {
    if (
      target === candidate ||
      target.startsWith(`${candidate}/`) ||
      candidate.startsWith(`${target}/`)
    ) {
      return true;
    }
  }
  return false;
}

export function isPortableTemplateAvatar(value: string): boolean {
  if (isRenderableAvatarImageDataUrl(value)) {
    if (value.length > AVATAR_MAX_DATA_URL_CHARS) {
      return false;
    }
    const comma = value.indexOf(",");
    if (comma < 0) {
      return false;
    }
    const metadata = value.slice(0, comma);
    const payload = value.slice(comma + 1);
    try {
      const base64 = /;base64(?:;|$)/i.test(metadata);
      if (payload.length === 0 || (base64 && !BASE64_PAYLOAD_PATTERN.test(payload))) {
        return false;
      }
      const bytes = base64
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "utf8");
      return bytes.byteLength > 0 && bytes.byteLength <= AVATAR_MAX_BYTES;
    } catch {
      return false;
    }
  }
  return isSafeTemplateRelativePath(value) && isSupportedLocalAvatarExtension(value);
}

export function isValidTemplateTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}
