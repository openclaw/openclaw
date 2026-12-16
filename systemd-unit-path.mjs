import path from "node:path";

export function resolveSystemdUserUnitDir(home, configHome) {
  const root =
    configHome && path.posix.isAbsolute(configHome) ? configHome : path.posix.join(home, ".config");
  return path.posix.join(root, "systemd", "user");
}
