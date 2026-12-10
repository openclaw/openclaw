import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { statePublicationCreationMigration } from "./openclaw-state-db-schema-v43-publication-creation.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";

it("upgrades without treating an existing publication as a PR creation", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE github_publication_requests (request_id TEXT PRIMARY KEY, pull_request_url TEXT) STRICT",
  );
  db.prepare("INSERT INTO github_publication_requests VALUES (?, ?)").run(
    "existing",
    "https://github.com/example/repo/pull/3",
  );
  expect(getOpenClawStatePredecessorSchema(42)).not.toContain("created_pr_node_id");
  expect(statePublicationCreationMigration.migrate(db, 42)).toBe(true);
  expect(
    db.prepare("SELECT created_pr_node_id FROM github_publication_requests").get(),
  ).toMatchObject({ created_pr_node_id: null });
  expect(statePublicationCreationMigration.migrate(db, 43)).toBe(false);
});
