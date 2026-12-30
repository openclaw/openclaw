import fs from "node:fs";

export const CONTROL_UI_BUILD_PREFIX = "control-ui.build-";

export function controlUiBuildSiblingPid(name) {
  const match =
    name.startsWith(CONTROL_UI_BUILD_PREFIX) &&
    /^([1-9]\d*)-[\w-]+(?:\.retired)?$/u.exec(name.slice(CONTROL_UI_BUILD_PREFIX.length));
  return match ? Number(match[1]) : null;
}

export function assertRealOutputRoot(rootPath, params = {}) {
  const fsImpl = params.fs ?? fs;
  let stat;
  try {
    stat = fsImpl.lstatSync(rootPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!stat.isSymbolicLink()) {
    return;
  }
  throw new Error(
    `Build output root "${rootPath}" is a symbolic link; refusing to mutate it. ` +
      `Remove the symlink or replace it with a real directory before building.`,
  );
}
