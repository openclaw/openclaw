// The key that a portable extraction uses for a package path: NFC, the Windows
// reserved-character mapping of tar's winchars.encode, and lower case.
// tar@8.0.5 applies this mapping before Windows extraction; the tarball check
// pins it against a real extraction in check-openclaw-package-tarball.test.ts.
export function portableExtractionPathKey(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[|<>?:]/gu, (char) => String.fromCodePoint(0xf000 + char.codePointAt(0)!))
    .toLowerCase();
}
