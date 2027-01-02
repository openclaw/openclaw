package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandMark
import ai.openclaw.app.ui.design.providerBrandSlug
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

/** The model, effort and speed that answer the next message. */
internal data class ChatComposerModel(
  val name: String,
  val provider: String?,
  val effort: String?,
  val fast: Boolean,
)

/** Claude's mark already says its name, so the label spends its width on the version. */
internal fun ChatComposerModel.visibleName(brand: String?): String = if (brand == "claude") name.removePrefix("Claude ").ifBlank { name } else name

@Composable
internal fun ChatComposerModel.spokenDescription(): String = listOfNotNull(nativeString("Model: \$name", name), effort, nativeString("Fast").takeIf { fast }).joinToString(", ")

/** One line at every text size: only the name gives up width. */
@Composable
internal fun ChatComposerModelLabel(
  model: ChatComposerModel,
  paneWidth: Dp,
  enabled: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  val narrow = paneWidth < 360.dp
  val brand = model.provider?.let { providerBrandSlug(context, it) }
  val description = model.spokenDescription()
  val fontSize =
    with(LocalDensity.current) {
      val widest = paneWidth * if (narrow && model.fast) 0.05f else 0.059f
      minOf(14.sp.toPx(), widest.toPx()).toSp()
    }
  val style = ClawTheme.type.label.copy(fontSize = fontSize, lineHeight = 1.2.em)
  Row(
    modifier =
      modifier
        .testTag("chat-composer-model")
        .height(ClawTheme.spacing.touchTarget)
        .clip(RoundedCornerShape(ClawTheme.radii.button))
        .semantics { contentDescription = description }
        .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
        .alpha(if (enabled) 1f else 0.5f)
        .padding(horizontal = if (narrow) 0.dp else 3.dp),
    horizontalArrangement = Arrangement.spacedBy(if (narrow) 2.dp else 4.dp, Alignment.End),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    brand?.let { ProviderBrandMark(it, size = 16.dp, tint = ClawTheme.colors.text) }
    Text(
      text = model.visibleName(brand),
      modifier = Modifier.weight(1f, fill = false),
      style = style.copy(letterSpacing = (-0.16).sp),
      color = ClawTheme.colors.text,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    model.effort?.let {
      Text(
        text = it,
        style = style.copy(fontWeight = FontWeight.Medium),
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        softWrap = false,
      )
    }
    if (model.fast) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_bolt), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.text)
    }
  }
}
