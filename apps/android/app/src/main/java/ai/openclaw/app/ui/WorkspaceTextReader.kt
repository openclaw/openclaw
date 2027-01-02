package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.chat.chatReadableTextChunks
import ai.openclaw.app.ui.chat.copyChatText
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawReaderSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Reads a workspace file over its folder, which stays where it was. [content] replaces the text while there is none. */
@Composable
internal fun WorkspaceTextReader(
  name: String,
  text: String?,
  onShare: () -> Unit,
  onDismiss: () -> Unit,
  shareFailure: (@Composable () -> Unit)?,
  content: @Composable () -> Unit,
) {
  val context = LocalContext.current
  ClawReaderSheet(
    title = name,
    onDismissRequest = onDismiss,
    actions = {
      if (!text.isNullOrEmpty()) {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
          contentDescription = nativeString("Copy code"),
          onClick = { copyChatText(context, text) },
          iconSize = 20.dp,
        )
      }
    },
    footer = shareFailure ?: text?.let { { ClawFooter { ClawTextButton(nativeString("Share file"), onShare, icon = ImageVector.vectorResource(R.drawable.ic_symbol_share)) } } },
  ) {
    Box(modifier = Modifier.fillMaxSize().padding(horizontal = 8.dp), contentAlignment = Alignment.TopCenter) {
      if (text.isNullOrEmpty()) {
        content()
      } else {
        val trimmed = remember(text) { text.trimEnd() }
        val chunks = remember(trimmed) { chatReadableTextChunks(trimmed) }
        SelectionContainer(Modifier.widthIn(max = 760.dp).fillMaxSize()) {
          LazyColumn(
            modifier =
              Modifier
                .fillMaxSize()
                .background(ClawTheme.colors.codeBg),
            contentPadding = PaddingValues(start = 26.dp, top = 16.dp, end = 26.dp, bottom = 30.dp),
          ) {
            itemsIndexed(chunks, key = { index, _ -> index }) { _, chunk ->
              Text(
                text = chunk,
                modifier = Modifier.fillMaxWidth(),
                style = ClawTheme.type.mono.copy(fontWeight = FontWeight.Medium, lineHeight = 19.9.sp),
                color = ClawTheme.colors.codeText,
              )
            }
          }
        }
      }
    }
  }
}
