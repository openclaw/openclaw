package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceTextScale
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The page itself already renders at the chosen size, so the sample needs no scaling of its own. */
@Composable
internal fun TextSizeSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val selected by viewModel.appearanceTextScale.collectAsState()
  val sample = ClawTheme.type.body.copy(lineHeight = 25.6.sp)
  SettingsPage(title = SettingsRoute.TextSize.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsLabel(nativeString("Preview"))
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 16.dp)) {
      Text(nativeString("Launch notes"), style = sample.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text)
      Text(nativeString("The release date is now at the top of the page."), Modifier.padding(top = 6.dp), style = sample, color = ClawTheme.colors.text)
    }
    SettingsGroup(nativeString("App text size"), exclusive = true) {
      AppearanceTextScale.entries.forEach { scale ->
        SettingsRadioRow(title = scale.label, selected = scale == selected, onClick = { viewModel.setAppearanceTextScale(scale) })
      }
    }
    SettingsNote(nativeString("Applied on top of your Android text size."))
  }
}
