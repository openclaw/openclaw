package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val MAX_JSON_DEPTH = 64
private val jsonWords = setOf("true", "false", "null")
private val jsonNumber = Regex("""-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?""")
private val levelIndent = 26.dp

/** Null when the text is not a whole object or list, or nests too deeply to browse. */
internal fun parseChatJson(source: String): JsonElement? {
  var depth = 0
  var inString = false
  var escaped = false
  for (char in source) {
    when {
      escaped -> {
        escaped = false
      }

      inString && char == '\\' -> {
        escaped = true
      }

      char == '"' -> {
        inString = !inString
      }

      inString -> {}

      char == '{' || char == '[' -> {
        if (++depth > MAX_JSON_DEPTH) return null
      }

      char == '}' || char == ']' -> {
        depth--
      }
    }
  }
  return runCatching { Json.parseToJsonElement(source) }.getOrNull()?.takeIf { it !is JsonPrimitive && it.hasOnlyJsonValues() }
}

/** The parser also takes words without quotes, which JSON does not have. */
private fun JsonElement.hasOnlyJsonValues(): Boolean =
  when (this) {
    is JsonObject -> values.all { it.hasOnlyJsonValues() }
    is JsonArray -> all { it.hasOnlyJsonValues() }
    is JsonPrimitive -> isString || content in jsonWords || jsonNumber.matches(content)
  }

private class JsonRow(
  val path: String,
  val name: String,
  val value: JsonElement,
  val depth: Int,
)

private fun JsonElement.children(): List<Pair<String, JsonElement>> =
  when (this) {
    is JsonObject -> entries.map { it.key to it.value }
    is JsonArray -> mapIndexed { index, value -> index.toString() to value }
    is JsonPrimitive -> emptyList()
  }

private fun visibleRows(
  element: JsonElement,
  open: Set<String>,
  path: String = "",
  depth: Int = 0,
): List<JsonRow> =
  element.children().flatMapIndexed { index, (name, value) ->
    val row = JsonRow("$path/$index", name, value, depth)
    if (row.path in open) listOf(row) + visibleRows(value, open, row.path, depth + 1) else listOf(row)
  }

/** Branches of a JSON value that open in place. The first one starts open. */
@Composable
internal fun ChatJsonTree(
  json: JsonElement,
  modifier: Modifier = Modifier,
) {
  var open by rememberSaveable(json) {
    val first = json.children().indexOfFirst { it.second !is JsonPrimitive }
    mutableStateOf(if (first < 0) emptySet() else setOf("/$first"))
  }
  val rows = remember(json, open) { visibleRows(json, open) }
  val guide = ClawTheme.colors.border
  SelectionContainer(modifier) {
    LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(start = 24.dp, top = 4.dp, end = 24.dp, bottom = 26.dp)) {
      items(rows.size, key = { rows[it].path }) { index ->
        val row = rows[index]
        val indented =
          Modifier
            .fillMaxWidth()
            .drawBehind {
              repeat(row.depth) { level ->
                val edge = (levelIndent * level + 9.5.dp).toPx()
                val x = if (layoutDirection == LayoutDirection.Ltr) edge else size.width - edge
                drawLine(guide, Offset(x, 0f), Offset(x, size.height), strokeWidth = 1.dp.toPx())
              }
            }.padding(start = levelIndent * row.depth)
        if (row.value is JsonPrimitive) {
          Text(nativeString("\$name: \$value", row.name, row.value.content), indented, style = treeStyle(), color = ClawTheme.colors.text)
        } else {
          val expanded = row.path in open
          JsonBranch(row.name, row.value.children().size, expanded, indented) {
            open = if (expanded) open - row.path else open + row.path
          }
        }
      }
    }
  }
}

@Composable
private fun JsonBranch(
  name: String,
  count: Int,
  expanded: Boolean,
  modifier: Modifier,
  onToggle: () -> Unit,
) {
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  Row(
    modifier =
      modifier
        .clickable(role = Role.Button, onClick = onToggle)
        .semantics { stateDescription = state }
        .heightIn(min = ClawTheme.spacing.touchTarget),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Icon(
      imageVector = ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_more else R.drawable.ic_symbol_chevron_right),
      contentDescription = null,
      modifier = Modifier.size(with(LocalDensity.current) { 18.sp.toDp() }),
      tint = ClawTheme.colors.text,
    )
    Text(name, Modifier.weight(1f, fill = false), style = treeStyle(), color = ClawTheme.colors.text)
    Text(count.toString(), style = ClawTheme.type.captionSmall, color = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun treeStyle() = ClawTheme.type.mono.copy(lineHeight = 21.sp)
