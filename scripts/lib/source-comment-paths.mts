export const sourceCommentRoots = ["src", "extensions", "ui/src", "packages", "scripts", "test"];

export function isSourceCommentPath(file: string) {
  return (
    sourceCommentRoots.some((root) => file.startsWith(`${root}/`)) &&
    /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
    !/(?:^|\/)(?:__fixtures__|fixtures|__generated__|generated|protocol-gen|dist|vendor|vendored|third[-_]party|node_modules|i18n\/locales)\//u.test(
      file,
    ) &&
    !/\.(?:generated|pb|min)\.[^.]+$/u.test(file)
  );
}
