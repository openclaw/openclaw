import os from "node:os";
import path from "node:path";
import {
  normalizeHomeDirValue,
  resolveEffectiveHomeDir,
  resolveOsHomeDir,
} from "@openclaw/normalization-core/home-dir";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { tryProcessCwd } from "./safe-cwd.js";

export { resolveEffectiveHomeDir, resolveOsHomeDir };

function getUserPathBaseDirectory() {
  return resolveGlobalSingleton(Symbol.for("openclaw.userPathBaseDirectory"), () => {
    const { AsyncLocalStorage } = process.getBuiltinModule("async_hooks");
    return new AsyncLocalStorage<string>();
  });
}

export function withUserPathBaseDirectory<T>(cwd: string | undefined, operation: () => T): T {
  return cwd === undefined
    ? operation()
    : getUserPathBaseDirectory().run(path.resolve(cwd), operation);
}

export function resolveRequiredHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const resolved = resolveEffectiveHomeDir(env, homedir) ?? tryProcessCwd();
  if (resolved) {
    return path.resolve(resolved);
  }
  throw new Error(
    "Unable to resolve an OpenClaw home: set OPENCLAW_HOME, HOME, or USERPROFILE, or run from an existing directory.",
  );
}

export function resolveRequiredOsHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const resolved = resolveOsHomeDir(env, homedir) ?? tryProcessCwd();
  if (resolved) {
    return path.resolve(resolved);
  }
  throw new Error(
    "Unable to resolve an OS home: set HOME or USERPROFILE, or run from an existing directory.",
  );
}

export function expandHomePrefix(
  input: string,
  opts?: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    homedir?: () => string;
  },
): string {
  if (!input.startsWith("~")) {
    return input;
  }
  const home =
    normalizeHomeDirValue(opts?.home) ??
    resolveEffectiveHomeDir(opts?.env ?? process.env, opts?.homedir ?? os.homedir);
  if (!home) {
    return input;
  }
  return input.replace(/^~(?=$|[\\/])/, () => home);
}

type HomePathOptions = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
};

function resolveAgainstUserBase(input: string): string {
  const base = getUserPathBaseDirectory().getStore();
  return base ? path.resolve(base, input) : path.resolve(input);
}

function resolvePathWithHome(
  input: string,
  opts: HomePathOptions | undefined,
  resolveHome: typeof resolveRequiredHomeDir,
  resolveExpanded: (input: string) => string = resolveAgainstUserBase,
): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return trimmed;
  }
  const expanded = trimmed.startsWith("~")
    ? expandHomePrefix(trimmed, {
        home: resolveHome(opts?.env ?? process.env, opts?.homedir ?? os.homedir),
        env: opts?.env,
        homedir: opts?.homedir,
      })
    : trimmed;
  return resolveExpanded(expanded);
}

function notADirectory(target: string): Error {
  return Object.assign(new Error(`ENOTDIR: not a directory, '${target}'`), {
    code: "ENOTDIR",
    path: target,
  });
}

function assertDirectoryIfPresent(target: string): void {
  const fs = process.getBuiltinModule("fs");
  try {
    if (!fs.statSync(target).isDirectory()) {
      throw notADirectory(target);
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

export function resolveFilesystemPath(input: string): string {
  if (process.platform === "win32") {
    return resolveAgainstUserBase(input);
  }
  const inputSegments = input.split("/");
  const last = inputSegments.at(-1);
  const requiresDirectory = input !== "" && (last === "" || last === ".");
  if (!inputSegments.includes("..")) {
    const resolved = resolveAgainstUserBase(input);
    if (requiresDirectory) {
      assertDirectoryIfPresent(resolved);
    }
    return resolved;
  }
  const unfolded = path.isAbsolute(input)
    ? input
    : `${getUserPathBaseDirectory().getStore() ?? process.cwd()}/${input}`;
  const fs = process.getBuiltinModule("fs");
  const segments = unfolded.split("/");
  let current = "/";
  for (const segment of segments) {
    if (segment === "..") {
      const directory = fs.lstatSync(current).isSymbolicLink() ? fs.realpathSync(current) : current;
      if (!fs.statSync(directory).isDirectory()) {
        throw notADirectory(directory);
      }
      current = path.dirname(directory);
    } else if (segment !== "" && segment !== ".") {
      current = path.join(current, segment);
    }
  }
  if (requiresDirectory) {
    assertDirectoryIfPresent(current);
  }
  return current;
}

export function resolveHomeRelativePath(input: string, opts?: HomePathOptions): string {
  return resolvePathWithHome(input, opts, resolveRequiredHomeDir);
}

export function resolveUserPath(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  if (!input) {
    return "";
  }
  return resolveHomeRelativePath(input, { env, homedir });
}

export function resolveUserFilesystemPath(input: string): string {
  if (!input) {
    return "";
  }
  return resolvePathWithHome(input, undefined, resolveRequiredHomeDir, resolveFilesystemPath);
}

export function resolveOsHomeRelativePath(input: string, opts?: HomePathOptions): string {
  return resolvePathWithHome(input, opts, resolveRequiredOsHomeDir);
}
