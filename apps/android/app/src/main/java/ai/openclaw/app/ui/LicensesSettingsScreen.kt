package ai.openclaw.app.ui

import ai.openclaw.app.AndroidLicenseNotice
import ai.openclaw.app.R
import ai.openclaw.app.androidLicenseSections
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.loadAndroidLicenseNotices
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun LicensesSettingsScreen(onBack: () -> Unit) {
  val context = LocalContext.current
  val notices = remember(context) { loadAndroidLicenseNotices(context.assets) }
  var query by rememberSaveable { mutableStateOf("") }
  var openFile by rememberSaveable { mutableStateOf<String?>(null) }
  val open = notices.firstOrNull { it.fileName == openFile }
  BackHandler(enabled = open != null) { openFile = null }

  // Keeps the search and scroll position of the list while a notice is open.
  rememberSaveableStateHolder().SaveableStateProvider(open?.fileName.orEmpty()) {
    if (open != null) {
      LicenseNoticePage(open) { openFile = null }
    } else {
      SettingsPage(title = SettingsRoute.Licenses.title.resolveNativeTextResource(), onBack = onBack) {
        if (notices.isEmpty()) {
          ClawEmptyState(nativeString("No notices in this build"), Modifier.heightIn(min = 320.dp))
          return@SettingsPage
        }
        val matches = notices.filter { matchesSettingsSearch(query, it.title) }
        SettingsSearchField(query, { query = it }, nativeString("Search licenses"))
        if (matches.isEmpty()) SettingsNoMatches(nativeString("No matching licenses")) { query = "" }
        SettingsList {
          matches.forEach { notice ->
            SettingsRow(
              title = notice.title,
              trailing = { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_article), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) },
              onClick = { openFile = notice.fileName },
            )
          }
        }
      }
    }
  }
}

@Composable
private fun LicenseNoticePage(
  notice: AndroidLicenseNotice,
  onBack: () -> Unit,
) {
  val sections = remember(notice) { androidLicenseSections(notice.text) }
  val mono = ClawTheme.type.mono.copy(lineHeight = 21.sp)
  SettingsPage(title = notice.title, onBack = onBack) {
    sections.artifacts.forEach { artifact ->
      CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        SelectionContainer(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
          FlowRow(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(artifact.substringBefore(':') + ":", style = mono, color = ClawTheme.colors.text)
            Text(artifact.substringAfter(':'), style = mono, color = ClawTheme.colors.accent)
          }
        }
      }
    }
    SettingsCode(sections.legalText, plain = true)
  }
}
