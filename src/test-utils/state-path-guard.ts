import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import * as statePaths from "../state/openclaw-state-db.paths.js";

export function useIsolatedStateGuard(): void {
  const resolveStatePath = statePaths.resolveOpenClawStateSqlitePath;
  const openDatabase = nodeSqlite.openNodeSqliteDatabase;
  let restore = () => {};
  beforeEach(() => {
    const testHome = process.env.OPENCLAW_TEST_HOME;
    if (!testHome) {
      throw new Error("State isolation checks require the shared isolated test home.");
    }
    const ownedRoot = resolveIdentityPathViaExistingAncestorSync(testHome);
    const assertOwnedPath = (pathname: string) => {
      const relative = path.relative(
        ownedRoot,
        resolveIdentityPathViaExistingAncestorSync(pathname),
      );
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`OpenClaw state escaped the isolated test home: ${pathname}`);
      }
    };
    const pathSpy = vi
      .spyOn(statePaths, "resolveOpenClawStateSqlitePath")
      .mockImplementation((env) => {
        const pathname = resolveStatePath(env);
        assertOwnedPath(pathname);
        return pathname;
      });
    const openSpy = vi
      .spyOn(nodeSqlite, "openNodeSqliteDatabase")
      .mockImplementation((location, options) => {
        if (location !== ":memory:") {
          assertOwnedPath(location);
        }
        return openDatabase(location, options);
      });
    restore = () => {
      openSpy.mockRestore();
      pathSpy.mockRestore();
    };
  });
  afterEach(() => restore());
}
