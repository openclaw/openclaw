package ai.openclaw.app.chat

import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.asStringOrNull
import kotlinx.serialization.json.JsonObject

/** Grouping identity: a repository or folder path, plus the device that owns a linked folder. */
internal data class SessionProjectIdentity(
  val path: String,
  val deviceId: String? = null,
) {
  val name: String get() = pathParts.lastOrNull() ?: path
  val pathParts: List<String> get() = path.split('/', '\\').filter(String::isNotEmpty)
}

/**
 * Live Gateway workspace fields of one session. [fields] holds only the keys a row carried, so a
 * partial event keeps omitted values while an explicit null clears them. Not written to the offline cache.
 */
data class SessionProjectSource(
  private val fields: Map<String, String?> = emptyMap(),
) {
  internal fun merge(next: SessionProjectSource): SessionProjectSource = SessionProjectSource(fields + next.fields)

  private fun value(key: String): String? = fields[key]?.trim()?.takeIf(String::isNotEmpty)

  /** Same precedence as web `resolveSessionWorkContext`, then `foldWorktreeCheckoutPath`. */
  internal val identity: SessionProjectIdentity?
    get() {
      value(DEVICE_PATH)?.let { path ->
        return foldWorktreeCheckoutPath(path)?.let { SessionProjectIdentity(it, value(DEVICE_ID)) }
      }
      val onNode = value(EXEC_NODE) != null
      val path =
        fields[REPOSITORY_URL]?.removeSuffix(".git")?.trim()?.takeIf(String::isNotEmpty)
          ?: value(WORKTREE_ROOT).takeUnless { onNode }
          ?: if (onNode) value(EXEC_CWD) else value(WORKSPACE_DIR) ?: value(SPAWNED_CWD)
      return path?.let(::foldWorktreeCheckoutPath)?.let { SessionProjectIdentity(it) }
    }

  companion object {
    private const val DEVICE_ID = "deviceFolder.deviceId"
    private const val DEVICE_PATH = "deviceFolder.path"
    private const val REPOSITORY_URL = "repository.url"
    private const val WORKTREE_ROOT = "worktree.repoRoot"
    private const val EXEC_NODE = "execNode"
    private const val EXEC_CWD = "execCwd"
    private const val WORKSPACE_DIR = "spawnedWorkspaceDir"
    private const val SPAWNED_CWD = "spawnedCwd"

    internal fun parse(row: JsonObject): SessionProjectSource =
      SessionProjectSource(
        buildMap {
          for (field in listOf(DEVICE_ID, DEVICE_PATH, REPOSITORY_URL, WORKTREE_ROOT)) {
            val (parent, child) = field.split('.')
            if (parent in row) put(field, row[parent].asObjectOrNull()?.get(child).asStringOrNull())
          }
          for (field in listOf(EXEC_NODE, EXEC_CWD, WORKSPACE_DIR, SPAWNED_CWD)) {
            if (field in row) put(field, row[field].asStringOrNull())
          }
        },
      )
  }
}

private val worktreeCheckout = Regex("""^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]""")

internal fun foldWorktreeCheckoutPath(path: String): String? {
  val trimmed = path.trimEnd('/', '\\')
  val root = worktreeCheckout.find(trimmed)?.groupValues?.get(1) ?: trimmed
  return root.takeIf(String::isNotEmpty)
}
