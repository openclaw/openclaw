---
summary: "Apply multi-file patches with the apply_patch tool"
read_when:
  - You need structured file edits across multiple files
  - You want to document or debug patch-based edits
title: "apply_patch tool"
---

`apply_patch` edits several files, or several places in a file, in one call. It takes
one required string, `input`:

```text
*** Begin Patch
*** Add File: path/to/file.txt
+line 1
+line 2
*** Update File: src/app.ts
@@ optional change context
-old line
+new line
*** Update File: src/old-name.ts
*** Move to: src/new-name.ts
@@
 context line
-old line
+new line
*** Update File: src/tail.ts
@@
+appended last line
*** End of File
*** Delete File: obsolete.txt
*** End Patch
```

`*** Move to:` goes on the line directly after its `*** Update File:` header.
`*** End of File` goes after a hunk that runs to the end of the file.

<a id="parameters" />

## Notes

- Paths can be relative to the workspace or absolute. `~/file` is in your home directory; use `./~/file` for a directory named `~`.
- `*** Add File:` and `*** Move to:` fail if the destination exists. To replace a file, delete it earlier in the same patch.
- New `.bat` and `.cmd` files use CRLF line endings on every platform. Updates and moves keep the existing line endings.
- Deleting a symlink removes the link, not its target. Inside a restricted workspace, you cannot add or move files through a symlinked directory.
- The tool is not available in memory-flush runs or in `read-only` sessions.

### Settings

| Key                                   | Default | Effect                                                                       |
| ------------------------------------- | ------- | ---------------------------------------------------------------------------- |
| `tools.exec.applyPatch.enabled`       | `true`  | Turns the tool on or off.                                                    |
| `tools.exec.applyPatch.allowModels`   | Unset   | Limits the tool to these models, for example `gpt-5.4` or `openai/gpt-5.4`.  |
| `tools.exec.applyPatch.workspaceOnly` | `false` | Restricts patches to the workspace.                                          |
| `tools.fs.workspaceOnly`              | `false` | Also restricts `apply_patch`. Clear both settings to remove the restriction. |

- `tools.exec.mode: "full"` does not lift these limits.
- A session permission mode overrides both `workspaceOnly` settings: `full` removes the limit; `guarded` and `workspace` apply it.
- Required workspace roots and sandbox limits always apply, also in `full`.
- If a patch is rejected, the Gateway log names the setting or root that blocked it.

## Example

```json
{
  "tool": "apply_patch",
  "input": "*** Begin Patch\n*** Update File: src/index.ts\n@@\n-const foo = 1\n+const foo = 2\n*** End Patch"
}
```

## Related

<CardGroup cols={2}>
  <Card title="Diffs" href="/tools/diffs" icon="code-compare">
    Read-only diff viewer for change presentation.
  </Card>
  <Card title="Exec tool" href="/tools/exec" icon="terminal">
    Shell command execution from the agent.
  </Card>
  <Card title="Code execution" href="/tools/code-execution" icon="square-code">
    Sandboxed remote Python analysis with xAI.
  </Card>
</CardGroup>
