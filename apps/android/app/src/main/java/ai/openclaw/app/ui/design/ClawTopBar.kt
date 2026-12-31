package ai.openclaw.app.ui.design

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

internal enum class ClawTopBarNavigation {
  Menu,
  Back,
}

private const val LARGE_FONT_SCALE = 1.6f
private val largeTitleSize = 28.dp

/** Page title with one way out. Pass no [navigation] when a permanent pane already offers it. */
@Composable
internal fun ClawTopBar(
  title: String,
  modifier: Modifier = Modifier,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  onNavigate: () -> Unit = {},
  navigationModifier: Modifier = Modifier,
  titleMaxLines: Int = 1,
  actions: @Composable RowScope.() -> Unit = {},
) {
  val large = LocalDensity.current.fontScale >= LARGE_FONT_SCALE
  Row(
    modifier = modifier.fillMaxWidth().heightIn(min = if (large) 78.dp else 64.dp).padding(horizontal = 8.dp, vertical = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    when (navigation) {
      ClawTopBarNavigation.Menu -> ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_menu), nativeString("Show Sidebar"), onNavigate, navigationModifier)
      ClawTopBarNavigation.Back -> ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), onNavigate, navigationModifier)
      null -> Unit
    }
    ClawPageTitle(title, ClawTheme.type.display, Modifier.weight(1f).padding(horizontal = 8.dp), titleMaxLines)
    actions()
  }
}

/** Page and sheet titles stop growing at 28 dp and wrap, so large text never pushes the actions away. */
@Composable
internal fun ClawPageTitle(
  title: String,
  style: TextStyle,
  modifier: Modifier = Modifier,
  maxLines: Int = 1,
) {
  val density = LocalDensity.current
  val large = density.fontScale >= LARGE_FONT_SCALE
  Text(
    text = title,
    modifier = modifier.semantics { heading() },
    style = if (large) style.copy(fontSize = with(density) { minOf(largeTitleSize, style.fontSize.toDp()).toSp() }, lineHeight = 1.16.em) else style,
    color = ClawTheme.colors.text,
    maxLines = if (large) Int.MAX_VALUE else maxLines,
    overflow = TextOverflow.Ellipsis,
  )
}
