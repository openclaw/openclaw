import fs from "node:fs";

export function copyTreeCloseOnExec(
  source: string,
  destination: string,
  options: { dereference?: boolean; filter?: (source: string) => boolean } = {},
): void {
  fs.cpSync(source, destination, {
    ...options,
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: options.filter ?? (() => true),
  });
}
