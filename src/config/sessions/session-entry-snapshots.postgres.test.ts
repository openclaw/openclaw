import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { skillCommandsToExplicitSelections } from "../../skills/discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../../skills/discovery/command-specs.js";
import { loadSkillRootRecords } from "../../skills/loading/skill-root-loader.js";
import { buildSkillSnapshotProjection } from "../../skills/loading/skill-snapshot-projection.js";
import * as skillPrompt from "../../skills/loading/workspace-skill-prompt.js";
import { getSkillsSnapshotVersion } from "../../skills/runtime/refresh-state.js";
import { closeSkillsWatchers } from "../../skills/runtime/refresh.js";
import {
  materializeSkillResources,
  prepareSkillResourceDelivery,
} from "../../skills/runtime/resources.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import { recordSkillFileHost } from "../../skills/skill-file-host.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { closeOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { selectReadableSessionEntryRows } from "./session-accessor.sqlite-entry-query.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import { promptReport } from "./system-prompt-report.test-support.js";

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !mixedAgentConnection)(
    `${engine} session entry snapshots`,
    () => {
      const environment = useMixedAgentPair("sqlite", engine);
      it("reads all snapshot fields together without dropping or mixing sparse rows", () =>
        withEngineStoreAdmission(() => {
          const options = { agentId: "main" };
          const database = openOpenClawAgentDatabase(options);
          const entries = [
            {
              sessionId: "a",
              updatedAt: 1,
              skillsSnapshot: { prompt: "first", skills: [] },
              systemPromptReport: promptReport(1, 2, 3),
              sessionDiffBaseline: {
                version: 1 as const,
                sessionId: "a",
                root: "/synthetic",
                files: [],
              },
            },
            { sessionId: "b", updatedAt: 2 },
            { sessionId: "c", updatedAt: 3, skillsSnapshot: { prompt: "last", skills: [] } },
          ];
          const expected = entries.map((entry) => ({ ...entry, delivery: { kind: "none" } }));
          runOpenClawAgentWriteTransaction((writer) => {
            for (const entry of entries) {
              writeSessionEntry(writer, "agent:main:" + entry.sessionId, entry);
            }
          }, options);
          for (const query of [
            selectReadableSessionEntryRows(database, "full").orderBy("session_key"),
            selectSessionEntryRows(database, "full").orderBy("session_key"),
          ]) {
            const { rows } = executeSqliteQuerySync(database.db, query);
            expect(rows.map((row) => parseSessionEntryJson(row))).toEqual(expected);
            if (engine === "postgres") {
              expect(query.compile().sql.match(/from "session_entry_snapshots"/g)).toHaveLength(1);
            }
          }
          const selected = executeSqliteQuerySync(
            database.db,
            selectSessionEntryRows(database, "list", ["agent:main:c"]).orderBy("session_key"),
          );
          expect(selected.rows.map((row) => parseSessionEntryJson(row))).toEqual([
            { sessionId: "a", updatedAt: 1, delivery: { kind: "none" } },
            expected[1],
            expected[2],
          ]);
        }));

      if (engine === "sqlite") {
        it("rehydrates saved directory and hidden flat skills after reopening storage", async () => {
          const workspaceDir = path.join(environment.root, "skill-roundtrip");
          const directory = path.join(workspaceDir, "skills", "legacy-directory");
          const agents = path.join(workspaceDir, "agents");
          const hiddenFile = path.join(agents, "hidden-review.md");
          const directoryBody =
            "---\nname: legacy-directory\ndescription: Legacy directory\n---\nDirectory instructions.\n";
          const hiddenBody =
            "---\nname: hidden-review\ndescription: Hidden review\n" +
            "user-invocable: true\ndisable-model-invocation: true\n---\nHidden instructions.\n";
          await fs.mkdir(directory, { recursive: true });
          await fs.mkdir(agents, { recursive: true });
          await fs.writeFile(path.join(directory, "SKILL.md"), directoryBody);
          await fs.writeFile(path.join(directory, "reference.txt"), "Directory companion");
          await fs.writeFile(hiddenFile, hiddenBody);
          await fs.writeFile(path.join(agents, "sibling.txt"), "Unselected sibling");
          const loadEntries = () =>
            [
              ...loadSkillRootRecords({ dir: directory, source: "openclaw-workspace" }),
              ...loadSkillRootRecords({
                dir: hiddenFile,
                source: "openclaw-extra",
                markdown: true,
              }),
            ].map((entry) =>
              Object.assign({}, entry, {
                skill: recordSkillFileHost(Object.assign({}, entry.skill), "gateway"),
              }),
            );
          const entries = loadEntries();
          expect(entries).toHaveLength(2);
          const snapshotVersion = getSkillsSnapshotVersion(workspaceDir);
          const snapshot = buildSkillSnapshotProjection({
            workspaceDir,
            eligible: entries,
            snapshotVersion,
          });
          expect(snapshot.resolvedSkills?.map((skill) => skill.name)).toEqual(["legacy-directory"]);
          expect(snapshot.discoverySkills?.map((skill) => skill.name)).toEqual([
            "legacy-directory",
          ]);
          const sessionKey = "agent:main:skill-roundtrip";
          const saved = withEngineStoreAdmission(() => {
            const options = { agentId: "main" };
            const before = openOpenClawAgentDatabase(options);
            runOpenClawAgentWriteTransaction(
              (writer) =>
                writeSessionEntry(writer, sessionKey, {
                  sessionId: "skill-roundtrip",
                  updatedAt: 10,
                  skillsSnapshot: snapshot,
                }),
              options,
            );
            closeOpenClawAgentDatabases(environment.root);
            const reopened = openOpenClawAgentDatabase(options);
            expect(reopened).not.toBe(before);
            const { rows } = executeSqliteQuerySync(
              reopened.db,
              selectSessionEntryRows(reopened, "full").where("session_key", "=", sessionKey),
            );
            expect(rows).toHaveLength(1);
            const restored = parseSessionEntryJson(rows[0]!);
            expect(restored?.skillsSnapshot).not.toHaveProperty("resolvedSkills");
            expect(restored?.skillsSnapshot).not.toHaveProperty("discoverySkills");
            closeOpenClawAgentDatabases(environment.root);
            if (!restored?.skillsSnapshot) {
              throw new Error("Stored skill snapshot missing");
            }
            const value: SkillSnapshot = restored.skillsSnapshot;
            return value;
          });
          expect(
            saved.skills.find((skill) => skill.name === "legacy-directory")?.source,
          ).not.toHaveProperty("resourceScope");
          expect(saved.skills.find((skill) => skill.name === "hidden-review")?.source).toEqual({
            filePath: hiddenFile,
            fileHost: "gateway",
            resourceScope: "file",
          });
          const originalBuild = skillPrompt.buildSkillSnapshot;
          using build = vi
            .spyOn(skillPrompt, "buildSkillSnapshot")
            .mockImplementation((root, options) =>
              originalBuild(root, { ...options, entries: loadEntries() }),
            );
          let materialized: Awaited<ReturnType<typeof materializeSkillResources>> | undefined;
          try {
            const hydrated = await resolveReusableWorkspaceSkillSnapshot({
              workspaceDir,
              existingSnapshot: saved,
              snapshotVersion,
              config: {},
              watch: false,
            });
            expect(hydrated.shouldRefresh).toBe(false);
            expect(build).toHaveBeenCalledWith(
              workspaceDir,
              expect.objectContaining({ matchesSnapshotSkill: expect.any(Function), watch: false }),
            );
            expect(hydrated.snapshot.resolvedSkills?.map((skill) => skill.name)).toEqual([
              "legacy-directory",
            ]);
            expect(
              hydrated.snapshot.discoverySkills?.some((skill) => skill.name === "hidden-review"),
            ).toBe(false);
            const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, { entries });
            const selected = skillCommandsToExplicitSelections(
              commands.filter((command) => command.skillName === "hidden-review"),
            );
            expect(selected).toHaveLength(1);
            const delivery = await prepareSkillResourceDelivery(
              hydrated.snapshot,
              () => {},
              selected,
              workspaceDir,
            );
            expect(delivery?.version).toBe(1);
            expect(
              delivery?.skills
                .find((skill) => skill.name === "legacy-directory")
                ?.files.map((file) => file.path),
            ).toEqual(["SKILL.md", "reference.txt"]);
            expect(
              delivery?.skills
                .find((skill) => skill.name === "hidden-review")
                ?.files.map((file) => file.path),
            ).toEqual(["SKILL.md"]);
            materialized = await materializeSkillResources(delivery!, () => {});
            const legacy = materialized.snapshot.resolvedSkills.find(
              (skill) => skill.name === "legacy-directory",
            )!;
            const hidden = materialized.snapshot.resolvedSkills.find(
              (skill) => skill.name === "hidden-review",
            )!;
            expect(await fs.readFile(legacy.filePath, "utf8")).toBe(directoryBody);
            expect(await fs.readFile(path.join(legacy.baseDir, "reference.txt"), "utf8")).toBe(
              "Directory companion",
            );
            expect(await fs.readFile(hidden.filePath, "utf8")).toBe(hiddenBody);
            await expect(
              fs.readFile(path.join(hidden.baseDir, "sibling.txt"), "utf8"),
            ).rejects.toMatchObject({ code: "ENOENT" });
            expect(await fs.readFile(path.join(agents, "sibling.txt"), "utf8")).toBe(
              "Unselected sibling",
            );
          } finally {
            try {
              await materialized?.cleanup();
            } finally {
              await closeSkillsWatchers(true);
            }
          }
        });
      }
    },
  );
}
