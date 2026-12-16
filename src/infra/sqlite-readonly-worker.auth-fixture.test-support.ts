import { requireNodeSqlite } from "./sqlite-native-runtime.js";

// The standalone retention child also uses this fixture, without Vitest.
export function seedAuthProfileRows(
  source: string,
  key = "synthetic",
  metadata?: Record<string, string>,
) {
  const store = {
    version: 1,
    profiles: {
      "fixture:default": {
        type: "api_key",
        provider: "fixture",
        key,
        ...(metadata ? { metadata } : {}),
      },
    },
  };
  const state = { lastGood: { fixture: "fixture:default" } };
  const database = new (requireNodeSqlite().DatabaseSync)(source);
  try {
    database.exec(`
      CREATE TABLE auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT);
      CREATE TABLE auth_profile_state (state_key TEXT PRIMARY KEY, state_json TEXT);
    `);
    database
      .prepare("INSERT INTO auth_profile_store VALUES (?, ?)")
      .run("primary", JSON.stringify(store));
    database
      .prepare("INSERT INTO auth_profile_state VALUES (?, ?)")
      .run("primary", JSON.stringify(state));
  } finally {
    database.close();
  }
  return { store, state };
}
