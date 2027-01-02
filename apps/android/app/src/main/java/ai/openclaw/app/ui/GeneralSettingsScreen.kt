package ai.openclaw.app.ui

import ai.openclaw.app.AppLanguage
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.appLanguageFromLocales
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.setAppLanguage
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawSecondaryButton
import android.icu.text.DisplayContext
import android.icu.text.LocaleDisplayNames
import android.icu.util.ULocale
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.core.app.LocaleManagerCompat
import java.text.Normalizer
import java.util.Locale

@Composable
internal fun GeneralSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val keepAwake by viewModel.preventSleep.collectAsState()
  val locale = LocalConfiguration.current.locales[0]
  val language = currentAppLanguage()
  SettingsPage(title = SettingsRoute.General.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup {
      SettingsRow(
        title = SettingsRoute.Language.title.resolveNativeTextResource(),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_language),
        value =
          if (language == AppLanguage.System) {
            listOf(nativeString("System"), languageName(systemAppLanguage(), locale)).joinToString(" · ")
          } else {
            languageName(language, locale)
          },
        onClick = { onOpenRoute(SettingsRoute.Language) },
      )
      SettingsSwitchRow(
        title = nativeString("Keep awake while working"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_light_mode),
        checked = keepAwake,
        onCheckedChange = viewModel::setPreventSleep,
      )
    }
  }
}

@Composable
internal fun LanguageSettingsScreen(onBack: () -> Unit) {
  var query by rememberSaveable { mutableStateOf("") }
  var selected by remember { mutableStateOf(currentAppLanguage()) }
  val locale = LocalConfiguration.current.locales[0]
  val systemName = languageName(systemAppLanguage(), locale)
  val rows =
    AppLanguage.entries
      .map { language ->
        val title = if (language == AppLanguage.System) nativeString("System") else languageName(language, locale)
        val detail = if (language == AppLanguage.System) systemName else language.displayName
        Triple(language, title, detail.takeIf { it != title })
      }.filter { (_, title, detail) -> matchesSettingsSearch(query, title, detail) }

  SettingsPage(title = SettingsRoute.Language.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsSearchField(query, { query = it }, nativeString("Search languages"))
    if (rows.isEmpty()) SettingsNoMatches(nativeString("No matching languages")) { query = "" }
    SettingsList(exclusive = true) {
      rows.forEach { (language, title, detail) ->
        SettingsRadioRow(
          title = title,
          detail = detail,
          selected = language == selected,
          onClick = {
            selected = language
            setAppLanguage(language)
          },
        )
      }
    }
  }
}

@Composable
internal fun SettingsNoMatches(
  title: String,
  onClear: () -> Unit,
) {
  ClawEmptyState(
    title = title,
    modifier = Modifier.heightIn(min = 320.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
    action = { ClawSecondaryButton(nativeString("Clear search"), onClear) },
  )
}

/** The translation Android's own language list selects while the app follows the system. */
@Composable
private fun systemAppLanguage(): AppLanguage = appLanguageFromLocales(LocaleManagerCompat.getSystemLocales(LocalContext.current)).takeIf { it != AppLanguage.System } ?: AppLanguage.English

internal fun languageName(
  language: AppLanguage,
  displayLocale: Locale,
): String {
  val tag =
    when (language) {
      AppLanguage.System -> return language.displayName
      AppLanguage.ChineseSimplified -> "zh-Hans"
      AppLanguage.ChineseTraditional -> "zh-Hant"
      else -> checkNotNull(language.languageTag)
    }
  return LocaleDisplayNames
    .getInstance(ULocale.forLocale(displayLocale), DisplayContext.STANDARD_NAMES, DisplayContext.CAPITALIZATION_FOR_UI_LIST_OR_MENU)
    .localeDisplayName(ULocale.forLanguageTag(tag))
}

private val combiningMarks = Regex("\\p{M}")

private fun String.searchKey(): String = Normalizer.normalize(trim(), Normalizer.Form.NFD).replace(combiningMarks, "").lowercase()

/** Finds [query] in any of [terms], ignoring case and accents, so "portugues" finds "Português". */
internal fun matchesSettingsSearch(
  query: String,
  vararg terms: String?,
): Boolean = query.searchKey().let { key -> terms.any { it?.searchKey()?.contains(key) == true } }
