package ai.openclaw.app.ui.chat

import java.util.Locale

// Compact model names for chips, controls and picker rows that already show who made the model.
//
// Beside the OpenAI mark, "GPT-6.2 Astra" reads as "6.2 Astra"; beside Anthropic's, "Claude Opus 5.5"
// reads as "Opus 5.5". Only the visible text changes: ids, selection, search and accessible names keep the
// full name. The Control UI (ui/src/lib/model-compact-name.ts), iOS and macOS follow the same rule, and all
// of them run the cases in apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json.

// Makers whose own mark or labeled group stands for the family their model names start with. A router or
// host is never a key here, so its mark cannot drop the family of a model someone else made.
private val makerFamilies = mapOf("anthropic" to "claude", "google" to "gemini", "openai" to "gpt")

// Tier and release words. Without a model name next to them, a version and a tier name nothing.
private val genericWords =
  setOf(
    "alpha", "base", "beta", "chat", "exp", "experimental", "fast", "fastest", "flash", "high", "highspeed",
    "instruct", "large", "latest", "lite", "low", "max", "medium", "micro", "mini", "nano", "plus", "preview",
    "pro", "reasoning", "small", "stable", "thinking", "tiny", "turbo", "ultra", "vision",
  )

private val nonAlphanumeric = Regex("[^\\p{L}\\p{N}]+")
private val modelWord = Regex("^\\p{L}{2,}$")
private val snapshotDigits = Regex("^\\d{6,}$")

private fun squash(value: String): String = value.lowercase(Locale.ROOT).replace(nonAlphanumeric, "")

/**
 * The name without its family word when [maker] is the visible maker and the rest still names a model.
 * [maker] is the provider whose mark or group heading sits beside the name; null when none does.
 */
internal fun compactModelName(
  name: String,
  modelId: String,
  maker: String?,
): String {
  // "Claude Opus 5.5 · anthropic": detail added to tell apart equal names stays as it is.
  val parts = name.trim().split(" · ")
  return (listOf(compactName(parts[0], modelId, maker)) + parts.drop(1)).joinToString(" · ")
}

private fun compactName(
  full: String,
  modelId: String,
  maker: String?,
): String {
  val family = maker?.trim()?.lowercase(Locale.ROOT)?.let(makerFamilies::get) ?: return full
  // "GPT-6.2 Astra" glues the version to the family; "GPT-OSS" is a different family.
  val match = Regex("^$family(?:\\s+|-(?=\\d))(.+)$", RegexOption.IGNORE_CASE).find(full) ?: return full
  // Only a catalog name that spells its own id drops a word. A custom name stays as written.
  val spelled = squash(full)
  val id = squash(modelId.substringAfterLast('/'))
  if (id != spelled && !(id.startsWith(spelled) && snapshotDigits.matches(id.removePrefix(spelled)))) return full
  val rest = match.groupValues[1].trim()
  val namesModel =
    rest.split(Regex("\\s+")).any { modelWord.matches(it) && it.lowercase(Locale.ROOT) !in genericWords }
  return if (namesModel) rest else full
}

internal data class ModelNameInput(
  val name: String,
  val modelId: String,
  val maker: String?,
)

/**
 * Compact names for choices shown together. A compact name that would match a different full name on screen
 * goes back to its full name; identical full names stay compact, and the provider detail tells them apart.
 */
internal fun compactModelNames(items: List<ModelNameInput>): List<String> {
  val compact = items.map { compactModelName(it.name, it.modelId, it.maker) }
  val fullNamesByLabel = mutableMapOf<String, MutableSet<String>>()
  items.zip(compact).forEach { (item, label) ->
    val full = item.name.trim().lowercase(Locale.ROOT)
    setOf(label.lowercase(Locale.ROOT), full).forEach { fullNamesByLabel.getOrPut(it) { mutableSetOf() }.add(full) }
  }
  return items.zip(compact).map { (item, label) ->
    if ((fullNamesByLabel[label.lowercase(Locale.ROOT)]?.size ?: 0) > 1) item.name.trim() else label
  }
}
