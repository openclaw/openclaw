import path from "node:path";
import { materializeErrorStack } from "./error-graph-internal.js";
import { isPathInside } from "./path-guards.js";

export function createSqliteTerminalOpenLatch(options: {
  closeByPath: (pathname: string, error: Error) => void;
}) {
  const failures = new Map<string, Error>();

  return {
    peek: (pathname: string): Error | undefined => failures.get(path.resolve(pathname)),
    get: (pathname: string): Error | undefined => failures.get(path.resolve(pathname)),
    values: (): Error[] => [...failures.values()],
    record: (pathname: string, error: Error): void => {
      const resolvedPath = path.resolve(pathname);
      materializeErrorStack(error);
      failures.set(resolvedPath, error);
      options.closeByPath(resolvedPath, error);
    },
    clear: (pathname: string): void => {
      failures.delete(path.resolve(pathname));
    },
    clearAll: (rootPath?: string): void => {
      for (const pathname of failures.keys()) {
        if (rootPath === undefined || isPathInside(rootPath, pathname)) {
          failures.delete(pathname);
        }
      }
    },
  };
}
