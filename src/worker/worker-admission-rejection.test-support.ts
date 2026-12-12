/**
 * Fixtures for the worker admission rejection record tests.
 *
 * The tool surface is shaped like the one a session-bound worker hello carries. `policy.pathScopePolicy`
 * is the field the model's path-visibility rules add and the one the generated key allowlist in
 * `compiled/protocol.generated/predicates.js` of this build does not know (measured 2026-12-12: the
 * compiled check rejects the frame, and TypeBox reports no error for it).
 */
export function toolSurfaceWithPathScopePolicy(): Record<string, unknown> {
  return {
    generation: "1",
    presentation: {
      codeMode: {
        enabled: true,
        executor: "node",
        mode: "only",
        timeoutMs: 60_000,
        memoryLimitBytes: 67_108_864,
        maxOutputBytes: 262_144,
        maxSnapshotBytes: 262_144,
        maxPendingToolCalls: 4,
        snapshotTtlSeconds: 300,
        searchDefaultLimit: 5,
        maxSearchLimit: 20,
      },
      toolSearch: { enabled: false, mode: "tools", searchDefaultLimit: 5, maxSearchLimit: 20 },
      forceDirectMessageTool: false,
    },
    tools: [
      {
        id: "read",
        execution: "placement",
        definition: { name: "read", label: "Read", description: "reads a file", parameters: {} },
      },
    ],
    policy: {
      workspaceOnly: true,
      readOnly: false,
      applyPatchEnabled: true,
      applyPatchWorkspaceOnly: true,
      imageSanitization: {},
      pathScopePolicy: {
        entries: [{ path: "/workspace/project", mode: "deny+conceal" }],
        allowExecWithEntries: true,
        unresolvedModel: false,
      },
    },
  };
}
