package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.LITERAL_TEXT_FEATURES
import android.text.Selection
import android.text.Spannable
import android.util.TypedValue
import android.widget.TextView
import android.widget.Toast
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView

/** The passage marked with the system's selection handles. */
internal class ChatTextSelection {
  var view: TextView? = null

  fun selectAll() {
    view?.let { view ->
      view.requestFocus()
      (view.text as? Spannable)?.let { Selection.selectAll(it) }
    }
  }

  fun passage(): String? {
    val view = view ?: return null
    val range = minOf(view.selectionStart, view.selectionEnd)..<maxOf(view.selectionStart, view.selectionEnd)
    return if (range.first < 0) null else view.text.substring(range).takeIf(String::isNotBlank)
  }
}

/** Where a selected passage can go. Neither sends anything. */
internal class ChatPassageQuotes(
  val here: ((String) -> Unit)? = null,
  val newChat: ((String) -> Unit)? = null,
)

@Composable
internal fun ChatSelectTextSheet(
  text: String,
  quotes: ChatPassageQuotes,
  onBack: () -> Unit,
  onDismiss: () -> Unit,
) {
  val selection = remember { ChatTextSelection() }
  ClawSheet(
    title = nativeString("Select text"),
    onDismissRequest = onDismiss,
    onBack = onBack,
    footer = { ChatSelectedTextActions(selection, quotes, onDismiss) },
  ) {
    ChatSelectableText(text, selection)
  }
}

/** Opens with everything selected, so Copy works at once and the handles narrow it down. */
@Composable
internal fun ChatSelectableText(
  text: String,
  selection: ChatTextSelection,
) {
  val colors = ClawTheme.colors
  val fontSizePx = with(LocalDensity.current) { 16.sp.toPx() }
  val lineHeightPx = with(LocalDensity.current) { 25.sp.roundToPx() }
  val pages = remember(text) { chatTextLayoutRanges(text) }
  var page by remember(text) { mutableIntStateOf(0) }
  key(text, page) {
    AndroidView(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
      factory = { context ->
        TextView(context).apply {
          typeface = resources.getFont(R.font.manrope_500_medium)
          fontFeatureSettings = LITERAL_TEXT_FEATURES
          includeFontPadding = false
          setTextIsSelectable(true)
          setText(text.substring(pages[page]), TextView.BufferType.SPANNABLE)
          selection.view = this
          post { selection.selectAll() }
        }
      },
      update = { view ->
        view.setTextSize(TypedValue.COMPLEX_UNIT_PX, fontSizePx)
        view.setLineHeight(lineHeightPx)
        view.setTextColor(colors.text.toArgb())
        view.highlightColor = colors.accentSoft.toArgb()
      },
      onRelease = { if (selection.view === it) selection.view = null },
    )
  }
  Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    ClawTextButton(nativeString("Select all"), selection::selectAll)
    if (pages.size > 1) {
      val number = page + 1
      val count = pages.size
      Text(nativeString("Page \$number of \$count", number, count), Modifier.weight(1f).padding(horizontal = 8.dp), style = ClawTheme.type.caption, color = colors.textMuted)
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_upward), nativeString("Previous page"), { page -= 1 }, enabled = page > 0)
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_downward), nativeString("Next page"), { page += 1 }, enabled = page < pages.lastIndex)
    }
  }
}

@Composable
internal fun ChatSelectedTextActions(
  selection: ChatTextSelection,
  quotes: ChatPassageQuotes,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val padding = PaddingValues(horizontal = 14.dp, vertical = 8.dp)
  val use = { action: (String) -> Unit ->
    val passage = selection.passage()
    if (passage == null) {
      Toast.makeText(context, nativeString("Select some text"), Toast.LENGTH_SHORT).show()
    } else {
      onDismiss()
      action(passage)
    }
  }
  ClawTextButton(nativeString("Copy"), { use { copyChatText(context, it) } }, contentPadding = padding)
  quotes.newChat?.let { ClawTextButton(nativeString("New chat"), { use(it) }, contentPadding = padding) }
  quotes.here?.let { ClawPrimaryButton(nativeString("Quote"), { use(it) }, contentPadding = padding) }
}
