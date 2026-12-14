import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import {
  inspectSqliteTargetCandidatePathsForSessionStorePath,
  listSqliteTargetCandidatePathsForSessionStorePath,
} from "./session-sqlite-target-paths.js";
import {
  prepareSqliteTargetFromSessionStorePath,
  resolveSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target.js";

describe("session target candidate inspection", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.restoreAllMocks());

  it("discovers family databases from orphan sidecars without changing agent filtering", () => {
    const directory = tempDirs.make("session-target-family-");
    for (const name of [
      "history.main.sqlite-wal",
      "history.main.2.sqlite-shm",
      "history.other.sqlite-journal",
    ]) {
      fs.writeFileSync(path.join(directory, name), "orphan sidecar");
    }
    const result = inspectSqliteTargetCandidatePathsForSessionStorePath(
      path.join(directory, "history.json"),
      "main",
    );
    expect(result.scanFailure).toBeUndefined();
    expect(result.paths.toSorted()).toEqual(
      ["history.sqlite", "history.main.2.sqlite", "history.main.sqlite"]
        .map((name) => path.join(directory, name))
        .toSorted(),
    );
  });

  it.each(["ENOENT", "EACCES", "EPERM", "EIO"])(
    "preserves strict listing behavior for %s",
    (code) => {
      const directory = tempDirs.make("session-target-scan-");
      const store = path.join(directory, "history.json");
      const error = Object.assign(new Error("synthetic directory scan failure"), { code });
      vi.spyOn(fs, "readdirSync").mockImplementation(() => {
        throw error;
      });
      const inspected = inspectSqliteTargetCandidatePathsForSessionStorePath(store);
      expect(inspected.paths).toEqual([path.join(directory, "history.sqlite")]);
      if (code === "ENOENT") {
        expect(inspected.scanFailure).toBeUndefined();
        expect(listSqliteTargetCandidatePathsForSessionStorePath(store)).toEqual(inspected.paths);
      } else {
        expect(inspected.scanFailure).toEqual({ directory, error });
        let thrown: unknown;
        try {
          listSqliteTargetCandidatePathsForSessionStorePath(store);
        } catch (cause) {
          thrown = cause;
        }
        expect(thrown).toBe(error);
      }
    },
  );
});

describe("resolveSqliteTargetFromSessionStorePath", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  it.each(["(multiple)", "  (multiple)  ", "stores/{agentId}/sessions.json", ""])(
    "rejects non-concrete store selector %j before resolving or opening it",
    async (storePath) => {
      expect(() => resolveSqliteTargetFromSessionStorePath(storePath)).toThrow(
        "Session storage requires a concrete store path",
      );
      await expect(prepareSqliteTargetFromSessionStorePath(storePath)).rejects.toThrow(
        "Session storage requires a concrete store path",
      );
    },
  );

  it("assigns a new exact SQLite locator to the configured default without caller capture", () => {
    const databasePath = path.resolve("tmp", "stores", "new-shared.sqlite");

    expect(
      resolveSqliteTargetFromSessionStorePath(databasePath, {
        agentId: "worker",
        defaultAgentId: "ops",
      }),
    ).toMatchObject({
      agentId: "ops",
      ownerSource: "configured-default",
      path: databasePath,
      shared: true,
    });
  });

  it("keeps a multiply registered exact SQLite locator shared", () => {
    const databasePath = path.resolve("tmp", "stores", "existing-shared.sqlite");

    expect(
      resolveSqliteTargetFromSessionStorePath(databasePath, {
        defaultAgentId: "main",
        registeredDatabases: [
          { agentId: "main", path: databasePath },
          { agentId: "ops", path: databasePath },
        ],
      }),
    ).toMatchObject({
      agentId: "main",
      ownerSource: "ambiguous-registry",
      path: databasePath,
      shared: true,
    });
  });

  it("keeps an incognito sentinel owned by its requested agent", () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-incognito-target-") };
    const databasePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "ops", env });

    expect(
      resolveSqliteTargetFromSessionStorePath(databasePath, {
        agentId: "ops",
        defaultAgentId: "main",
        env,
      }),
    ).toEqual({ agentId: "ops", path: databasePath });
  });

  it("keeps custom store targets distinct when templates share a directory", () => {
    const dir = path.join("tmp", "stores");

    expect(resolveSqliteTargetFromSessionStorePath(path.join(dir, "main.json"))).toMatchObject({
      path: path.resolve(dir, "main.sqlite"),
    });
    expect(resolveSqliteTargetFromSessionStorePath(path.join(dir, "worker.json"))).toMatchObject({
      path: path.resolve(dir, "worker.sqlite"),
    });
  });

  it("keeps shared custom store targets distinct by agent", () => {
    const storePath = path.join("tmp", "stores", "shared-sessions.json");

    expect(resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" })).toMatchObject({
      path: path.resolve("tmp", "stores", "shared-sessions.sqlite"),
    });
    expect(resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "work" })).toMatchObject({
      path: path.resolve("tmp", "stores", "shared-sessions.work.sqlite"),
    });
  });

  it("keeps basename-matching non-owners on a distinct suffixed target", () => {
    const storePath = path.join("tmp", "stores", "ops.json");

    expect(resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path).toBe(
      path.resolve("tmp", "stores", "ops.sqlite"),
    );
    expect(
      resolveSqliteTargetFromSessionStorePath(storePath, {
        agentId: "ops",
        defaultAgentId: "main",
      }).path,
    ).toBe(path.resolve("tmp", "stores", "ops.ops.sqlite"));
  });

  it.each(["ops.sqlite", `${path.sep}ops.sqlite`, `ops.sqlite${path.sep}`])(
    "lets the registered owner retain the unsuffixed target through input spelling %j",
    (registeredSuffix) => {
      const missingDir = path.join(tempDirs.make("openclaw-registered-session-target-"), "future");
      const storePath = path.join(missingDir, "ops.json");
      const registeredDatabases = [
        { agentId: "ops", path: `${missingDir}${path.sep}${registeredSuffix}` },
      ];

      expect(
        resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId: "ops",
          defaultAgentId: "main",
          registeredDatabases,
        }),
      ).toMatchObject({
        path: path.join(missingDir, "ops.sqlite"),
        ownerSource: "database-registry",
        unsuffixedOwnerAgentId: "ops",
      });
      expect(
        resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId: "main",
          defaultAgentId: "main",
          registeredDatabases,
        }),
      ).toMatchObject({
        path: path.join(missingDir, "ops.main.sqlite"),
        ownerSource: "database-registry",
        unsuffixedOwnerAgentId: "ops",
      });
    },
  );

  it
    .runIf(process.platform !== "win32")
    .each([`missing${path.sep}${path.sep}ops.sqlite`, `missing${path.sep}ops.sqlite${path.sep}`])(
    "does not normalize a missing registered symlink target %j into ownership",
    (target) => {
      const dir = tempDirs.make("openclaw-registered-session-symlink-");
      const aliasPath = path.join(dir, "alias.sqlite");
      fs.symlinkSync(target, aliasPath);

      expect(
        resolveSqliteTargetFromSessionStorePath(path.join(dir, "missing", "ops.json"), {
          agentId: "main",
          defaultAgentId: "main",
          registeredDatabases: [{ agentId: "ops", path: aliasPath }],
        }),
      ).toMatchObject({
        path: path.join(dir, "missing", "ops.sqlite"),
        ownerSource: "configured-default",
        unsuffixedOwnerAgentId: "main",
      });
    },
  );

  it("skips a conventional suffix persisted for another owner", () => {
    const storePath = path.join("tmp", "stores", "shared.json");
    const occupiedPath = path.resolve("tmp", "stores", "shared.worker.sqlite");

    expect(
      resolveSqliteTargetFromSessionStorePath(storePath, {
        agentId: "worker",
        defaultAgentId: "main",
        registeredDatabases: [{ agentId: "ops", path: occupiedPath }],
      }).path,
    ).toBe(path.resolve("tmp", "stores", "shared.worker.2.sqlite"));
  });

  it.each([
    { extension: "sqlite", registeredAgentId: "ops" },
    { extension: "json", registeredAgentId: "main" },
  ])(
    "rejects inconclusive ownership for a $extension locator and retries after recovery",
    ({ extension, registeredAgentId }) => {
      const root = fs.realpathSync(tempDirs.make("openclaw-inconclusive-session-owner-"));
      const occupiedNames = Array.from("bcdefghijklmnopqrstuvwxyz0123456789");
      for (const name of occupiedNames) {
        fs.writeFileSync(path.join(root, name), "preserve");
      }
      const missingDirectory = path.join(root, "a");
      const resolve = () =>
        resolveSqliteTargetFromSessionStorePath(
          path.join(missingDirectory, `shared.${extension}`),
          {
            agentId: "main",
            defaultAgentId: "main",
            registeredDatabases: [
              { agentId: registeredAgentId, path: path.join(missingDirectory, "unrelated.sqlite") },
            ],
          },
        );

      expect(resolve).toThrow("Cannot determine whether database paths alias");
      expect(fs.readdirSync(root).toSorted()).toEqual(occupiedNames.toSorted());
      for (const name of occupiedNames) {
        fs.unlinkSync(path.join(root, name));
      }
      expect(resolve()).toMatchObject({
        agentId: "main",
        ownerSource: "configured-default",
        path: path.join(missingDirectory, "shared.sqlite"),
      });
      expect(fs.readdirSync(root)).toEqual([]);
    },
  );

  for (const [name, agentId, registrations, expectedFile] of [
    [
      "does not treat ambiguous suffix registration as ownership",
      "worker",
      [
        ["worker", "shared.worker.sqlite"],
        ["ops", "shared.worker.sqlite"],
      ],
      "shared.worker.2.sqlite",
    ],
    [
      "does not assign an ambiguously registered unsuffixed target to the default",
      "main",
      [
        ["main", "shared.sqlite"],
        ["ops", "shared.sqlite"],
      ],
      "shared.main.sqlite",
    ],
    [
      "searches past every occupied suffix for the first free target",
      "worker",
      Array.from({ length: 33 }, (_, offset) => {
        const index = offset + 1;
        const fileName = index === 1 ? "shared.worker.sqlite" : `shared.worker.${index}.sqlite`;
        return ["ops", fileName] as const;
      }),
      "shared.worker.34.sqlite",
    ],
    [
      "ignores a sparse huge suffix when the conventional suffix is free",
      "worker",
      [["ops", "shared.worker.2147483647.sqlite"]],
      "shared.worker.sqlite",
    ],
    [
      "does not treat noncanonical numeric suffix spellings as occupied indices",
      "worker",
      [
        ["ops", "shared.worker.sqlite"],
        ["ops", "shared.worker.02.sqlite"],
      ],
      "shared.worker.2.sqlite",
    ],
  ] as const) {
    it(name, () => {
      const storePath = path.join("tmp", "stores", "shared.json");
      const registeredDatabases = registrations.map(([registeredAgentId, fileName]) => ({
        agentId: registeredAgentId,
        path: path.resolve("tmp", "stores", fileName),
      }));

      expect(
        resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId,
          defaultAgentId: "main",
          registeredDatabases,
        }).path,
      ).toBe(path.resolve("tmp", "stores", expectedFile));
    });
  }

  it.runIf(process.platform !== "win32")("treats dangling suffix symlinks as occupied", () => {
    const dir = tempDirs.make("openclaw-session-suffix-symlink-");
    const storePath = path.join(dir, "shared.json");
    fs.symlinkSync(path.join(dir, "missing-target.sqlite"), path.join(dir, "shared.worker.sqlite"));

    expect(
      resolveSqliteTargetFromSessionStorePath(storePath, {
        agentId: "worker",
        defaultAgentId: "main",
      }).path,
    ).toBe(path.join(dir, "shared.worker.2.sqlite"));
  });

  it.runIf(process.platform !== "win32")(
    "does not assign a dangling unsuffixed symlink to the default",
    () => {
      const dir = tempDirs.make("openclaw-session-unsuffixed-symlink-");
      const storePath = path.join(dir, "shared.json");
      fs.symlinkSync(path.join(dir, "missing-target.sqlite"), path.join(dir, "shared.sqlite"));

      expect(
        resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId: "main",
          defaultAgentId: "main",
        }).path,
      ).toBe(path.join(dir, "shared.main.sqlite"));
    },
  );

  it("propagates non-missing target-directory inspection errors", () => {
    const dir = tempDirs.make("openclaw-session-suffix-inspection-");
    const blocker = path.join(dir, "not-a-directory");
    fs.writeFileSync(blocker, "blocked\n");

    expect(() =>
      resolveSqliteTargetFromSessionStorePath(path.join(blocker, "shared.json"), {
        agentId: "worker",
        defaultAgentId: "main",
      }),
    ).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
  });

  it.each(["sqlite", "json"])(
    "propagates path inspection errors for a registered %s locator",
    (extension) => {
      const dir = tempDirs.make("openclaw-registered-session-inspection-");
      const storePath = path.join(dir, `invalid\0.${extension}`);

      expect(() =>
        resolveSqliteTargetFromSessionStorePath(storePath, {
          registeredDatabases: [
            { agentId: "main", path: path.join(dir, "invalid\0.sqlite") },
            { agentId: "main", path: path.join(dir, "invalid\0.main.sqlite") },
          ],
          isSameDatabasePath: (left, right) => left === right,
        }),
      ).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }));
    },
  );

  it("keeps shared custom sessions.json targets distinct by agent", () => {
    const storePath = path.join("tmp", "stores", "sessions.json");

    expect(resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" })).toMatchObject({
      path: path.resolve("tmp", "stores", "openclaw-agent.sqlite"),
    });
    expect(resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "work" })).toMatchObject({
      path: path.resolve("tmp", "stores", "openclaw-agent.work.sqlite"),
    });
  });
});
