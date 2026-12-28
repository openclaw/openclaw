export function withLegacySubagentMaintenanceProtected(schema: string): string {
  return schema
    .replace("  maintenance_protected INTEGER,\n", "")
    .replace(
      "CREATE INDEX IF NOT EXISTS idx_subagent_runs_maintenance_protected\n  ON subagent_runs(created_at, run_id)\n  WHERE maintenance_protected IS NULL OR maintenance_protected != 0;\n",
      "",
    );
}

export function withLegacySecretStoreInjection(schema: string): string {
  return schema.replace("  injection TEXT,\n", "").replace('  "injection" text COLLATE "C",\n', "");
}
