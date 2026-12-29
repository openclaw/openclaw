export function createMemoryImportPlan(description: string) {
  return {
    agentId: "main",
    workspace: "/synthetic/workspace",
    providers: [
      {
        providerId: "codex",
        label: "Codex",
        description,
        planFingerprint: "a".repeat(64),
        found: true,
        source: "/synthetic/codex",
        target: "/synthetic/workspace",
        summary: {
          total: 1,
          planned: 1,
          migrated: 0,
          skipped: 0,
          conflicts: 0,
          errors: 0,
          sensitive: 0,
        },
        items: [
          {
            id: "memory:codex:MEMORY.md",
            status: "planned",
            source: "/synthetic/codex/MEMORY.md",
            target: "/synthetic/workspace/memory/imports/codex/MEMORY.md",
            details: {
              collectionId: "codex",
              collectionLabel: "Codex",
              relativePath: "MEMORY.md",
            },
          },
        ],
      },
    ],
  };
}
