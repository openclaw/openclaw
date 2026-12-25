export const BUNDLED_DEVELOPMENT_FILE_PATTERN = /\.(?:d\.[cm]?ts|map)$/u;

// First-party bundles (notably @openclaw/ai) are staged after inventory generation.
export function isBundledDevelopmentFile(file) {
  return (
    file.startsWith("node_modules/") &&
    !file.startsWith("node_modules/@openclaw/") &&
    BUNDLED_DEVELOPMENT_FILE_PATTERN.test(file)
  );
}
