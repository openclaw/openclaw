package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceSyncState
import ai.openclaw.app.AppearanceTextScale
import ai.openclaw.app.AppearanceThemeFamily
import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.appearanceAccentPalette
import ai.openclaw.app.appearanceAccentPreferenceValue
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.node.parseHexColorArgb
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawColorsForTheme
import ai.openclaw.app.ui.design.clawFocusRing
import android.app.UiModeManager
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.time.LocalTime

private val themeModes = listOf(AppearanceThemeMode.System, AppearanceThemeMode.Light, AppearanceThemeMode.Dark)

@Composable
internal fun AppearanceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val textScale by viewModel.appearanceTextScale.collectAsState()
  val themeMode by viewModel.appearanceThemeMode.collectAsState()
  val family by viewModel.appearanceThemeFamily.collectAsState()
  val accent by viewModel.appearanceAccentArgb.collectAsState()
  val gatewayAccent by viewModel.gatewayAccentArgb.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val accentName =
    if (accent == null && gatewayAccent != null) {
      listOf(nativeString("Theme default"), nativeString("\$gatewayName Gateway", gatewayName)).joinToString(" · ")
    } else {
      appearanceAccentName(accent)
    }

  SettingsPage(title = SettingsRoute.Appearance.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup {
      SettingsRow(
        title = SettingsRoute.ThemeFamily.title.resolveNativeTextResource(),
        leading = { ThemeSamples(family, accent ?: gatewayAccent) },
        value = family.displayLabel,
        onClick = { onOpenRoute(SettingsRoute.ThemeFamily) },
      )
    }
    SettingsLabel(nativeString("Color mode"))
    SettingsSegments(themeModes, themeMode, viewModel::setAppearanceThemeMode, ::appearanceThemeSummary)
    SettingsLabel(nativeString("Accent color"))
    AccentPicker(family, selected = accent, inherited = gatewayAccent, onSelect = viewModel::setAppearanceAccentArgb)
    SettingsNote(accentName, live = true, leading = accent?.takeIf { it !in appearanceAccentPalette }?.let { custom -> { ColorSample(Color(custom), 16.dp) } })
    SettingsGroup { ThemeSyncRow(viewModel) { onOpenRoute(SettingsRoute.ThemeSync) } }
    SettingsGroup {
      SettingsRow(
        title = SettingsRoute.TextSize.title.resolveNativeTextResource(),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_format_size),
        value = textScale.label,
        onClick = { onOpenRoute(SettingsRoute.TextSize) },
      )
    }
  }
}

internal val AppearanceTextScale.label: String get() = NumberFormat.getPercentInstance().format(factor)

@Composable
internal fun ThemeFamilySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val selected by viewModel.appearanceThemeFamily.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  SettingsPage(title = SettingsRoute.ThemeFamily.title.resolveNativeTextResource(), onBack = onBack) {
    BoxWithConstraints(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
      val minimum = maxOf(136.dp, 114.dp * LocalDensity.current.fontScale)
      val columns = if (maxWidth >= 552.dp) 3 else ((maxWidth + 8.dp) / (minimum + 8.dp)).toInt().coerceAtLeast(1)
      Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        AppearanceThemeFamily.entries.chunked(columns).forEach { families ->
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            families.forEach { family -> ThemeFamilyCard(family, family == selected, Modifier.weight(1f)) { viewModel.setAppearanceThemeFamily(family) } }
            repeat(columns - families.size) { Spacer(Modifier.weight(1f)) }
          }
        }
      }
    }
    if (!connected) SettingsGroup { ThemeSyncRow(viewModel) { onOpenRoute(SettingsRoute.ThemeSync) } }
  }
}

@Composable
private fun ThemeFamilyCard(
  family: AppearanceThemeFamily,
  selected: Boolean,
  modifier: Modifier,
  onClick: () -> Unit,
) {
  val colors = ClawTheme.colors
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(20.dp)
  Column(
    modifier
      .clip(shape)
      .background(if (selected) colors.accentSoft else colors.surface)
      .border(2.dp, if (selected) colors.selectedAccent else Color.Transparent, shape)
      .clawFocusRing(interactionSource, shape)
      .selectable(selected, interactionSource, LocalIndication.current, role = Role.RadioButton, onClick = onClick)
      .padding(14.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    Row(Modifier.fillMaxWidth().heightIn(min = 24.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
      ThemeSamples(family, accentArgb = null, size = 20.dp)
      if (selected) Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(21.dp), tint = colors.selectedText)
    }
    Text(family.displayLabel, style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = if (selected) colors.selectedText else colors.text)
  }
}

@Composable
internal fun ThemeSyncSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val family by viewModel.appearanceThemeFamily.collectAsState()
  val mode by viewModel.appearanceThemeMode.collectAsState()
  val accent by viewModel.appearanceAccentArgb.collectAsState()
  val gatewayAccent by viewModel.gatewayAccentArgb.collectAsState()
  val sync by viewModel.appearanceSync.collectAsState()
  val uiModeManager = LocalContext.current.getSystemService(UiModeManager::class.java)
  val deviceNightMode = uiModeManager?.nightMode
  val deviceDark =
    deviceSystemDark(
      appThemeMode = mode,
      appConfigDark = isSystemInDarkTheme(),
      deviceNightMode = deviceNightMode,
      customNightStart = if (deviceNightMode == UiModeManager.MODE_NIGHT_CUSTOM) uiModeManager.customNightModeStart else null,
      customNightEnd = if (deviceNightMode == UiModeManager.MODE_NIGHT_CUSTOM) uiModeManager.customNightModeEnd else null,
    )

  @Composable
  fun Theme(
    title: String,
    shownFamily: AppearanceThemeFamily,
    shownMode: AppearanceThemeMode,
    shownAccent: Long?,
    onClick: (() -> Unit)? = null,
  ) = SettingsRow(
    title = title,
    detail =
      listOf(
        shownFamily.displayLabel,
        appearanceThemeSummary(shownMode),
        if (shownAccent == null && gatewayAccent != null) nativeString("Gateway accent") else appearanceAccentName(shownAccent),
      ).joinToString(" · "),
    leading = { ThemeSamples(shownFamily, shownAccent ?: gatewayAccent, dark = shownMode.isDark(deviceDark)) },
    onClick = onClick,
    trailing = onClick?.let { { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) } },
  )

  SettingsPage(title = SettingsRoute.ThemeSync.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(settingsGatewayName(viewModel)) {
      Theme(nativeString("This phone"), family, mode, accent) { onOpenRoute(SettingsRoute.Appearance) }
      sync.shared?.let { shared ->
        Theme(
          nativeString("Other devices"),
          shared["ui.theme"]?.let { AppearanceThemeFamily.fromRawValue(it) } ?: family,
          shared["ui.themeMode"]?.let { AppearanceThemeMode.fromRawValue(it) } ?: mode,
          if ("ui.accent" in shared) shared["ui.accent"]?.let(::parseHexColorArgb) else accent,
        )
      }
    }
    SettingsNote(themeSyncStatus(viewModel, sync), live = true)
  }
}

internal fun deviceSystemDark(
  appThemeMode: AppearanceThemeMode,
  appConfigDark: Boolean,
  deviceNightMode: Int?,
  customNightStart: LocalTime? = null,
  customNightEnd: LocalTime? = null,
  now: LocalTime = LocalTime.now(),
): Boolean =
  if (appThemeMode == AppearanceThemeMode.System) {
    appConfigDark
  } else {
    when (deviceNightMode) {
      UiModeManager.MODE_NIGHT_YES -> true
      UiModeManager.MODE_NIGHT_NO -> false
      UiModeManager.MODE_NIGHT_CUSTOM -> customNightScheduleDark(now, customNightStart, customNightEnd) ?: appConfigDark
      else -> appConfigDark
    }
  }

private fun customNightScheduleDark(
  now: LocalTime,
  start: LocalTime?,
  end: LocalTime?,
): Boolean? {
  if (start == null || end == null) return null
  return when {
    start == end -> false
    start < end -> !now.isBefore(start) && now.isBefore(end)
    else -> !now.isBefore(start) || now.isBefore(end)
  }
}

@Composable
private fun ThemeSyncRow(
  viewModel: MainViewModel,
  onClick: () -> Unit,
) {
  val sync by viewModel.appearanceSync.collectAsState()
  SettingsRow(
    title = SettingsRoute.ThemeSync.title.resolveNativeTextResource(),
    detail = themeSyncStatus(viewModel, sync),
    icon = ImageVector.vectorResource(if (sync.connected) R.drawable.ic_symbol_sync else R.drawable.ic_symbol_cloud_off),
    onClick = onClick,
  )
}

private val themeChoiceTitles =
  mapOf(
    "ui.theme" to nativeText("Theme family"),
    "ui.themeMode" to nativeText("Color mode"),
    "ui.accent" to nativeText("Accent color"),
  )

@Composable
private fun themeSyncStatus(
  viewModel: MainViewModel,
  sync: AppearanceSyncState,
): String {
  val gatewayName = settingsGatewayName(viewModel)
  val localTitles = themeChoiceTitles.filterKeys { it in sync.localOnly }.values
  val localChoices = localTitles.map { it.resolveNativeTextResource() }.joinToString()
  return when {
    sync.pending -> nativeString("Saved on this phone · Sync pending")
    sync.localOnly.size == themeChoiceTitles.size -> nativeString("Saved on this phone")
    sync.localOnly.isNotEmpty() -> nativeString("Only on this phone: \$choices", localChoices)
    !sync.connected -> nativeString("\$gatewayName is offline", gatewayName)
    sync.fromGateway -> nativeString("Theme and accent from \$gatewayName", gatewayName)
    else -> nativeString("Synced across devices")
  }
}

@Composable
private fun AccentPicker(
  family: AppearanceThemeFamily,
  selected: Long?,
  inherited: Long?,
  onSelect: (Long?) -> Unit,
) {
  val dark = LocalResolvedAppearanceIsDark.current
  val themeAccent = inherited?.let(::Color) ?: remember(dark, family) { familyAccent(dark, family) }
  Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
    BoxWithConstraints(Modifier.widthIn(max = 450.dp).selectableGroup()) {
      val columns = ((maxWidth + 4.dp) / 52.dp).toInt().coerceIn(1, 5)
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        (listOf<Long?>(null) + appearanceAccentPalette).chunked(columns).forEach { row ->
          Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            row.forEach { argb -> AccentSwatch(argb, themeAccent, argb == selected, Modifier.weight(1f)) { onSelect(argb) } }
            repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
          }
        }
      }
    }
  }
}

@Composable
private fun AccentSwatch(
  argb: Long?,
  themeAccent: Color,
  selected: Boolean,
  modifier: Modifier,
  onClick: () -> Unit,
) {
  val colors = ClawTheme.colors
  val interactionSource = remember { MutableInteractionSource() }
  val name = appearanceAccentName(argb)
  val color = argb?.let(::Color) ?: themeAccent
  val shape = if (argb == null) RoundedCornerShape(10.dp) else CircleShape
  val outline = if (argb == null) RoundedCornerShape(15.dp) else CircleShape
  Box(
    modifier
      .heightIn(min = 52.dp)
      .clip(RoundedCornerShape(24.dp))
      .clawFocusRing(interactionSource, RoundedCornerShape(24.dp))
      .selectable(selected, interactionSource, LocalIndication.current, role = Role.RadioButton, onClick = onClick)
      .semantics { contentDescription = name },
    contentAlignment = Alignment.Center,
  ) {
    Box(Modifier.size(44.dp).border(2.dp, if (selected) colors.text else Color.Transparent, outline), contentAlignment = Alignment.Center) {
      Box(
        Modifier
          .size(34.dp)
          .background(if (argb == null) colors.surface else color, shape)
          .border(if (argb == null) 4.dp else 1.dp, if (argb == null) color else lerp(color, colors.text, 0.58f), shape),
        contentAlignment = Alignment.Center,
      ) {
        if (argb == null) {
          Icon(ImageVector.vectorResource(R.drawable.ic_symbol_palette), contentDescription = null, modifier = Modifier.size(20.dp), tint = colors.text)
        } else if (selected) {
          Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = if (color.luminance() > 0.179f) Color.Black else Color.White)
        }
      }
    }
  }
}

/** The family's own accent. [clawColorsForTheme] adjusts `accent` for reading; the soft tint keeps the original hue. */
private fun familyAccent(
  dark: Boolean,
  family: AppearanceThemeFamily,
): Color = clawColorsForTheme(dark, family, accentArgb = null).accentSoft.copy(alpha = 1f)

@Composable
private fun ThemeSamples(
  family: AppearanceThemeFamily,
  accentArgb: Long?,
  size: Dp = 16.dp,
  dark: Boolean = LocalResolvedAppearanceIsDark.current,
) {
  val palette = remember(dark, family, accentArgb) { clawColorsForTheme(dark, family, accentArgb) }
  Row(Modifier.clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    listOf(accentArgb?.let(::Color) ?: familyAccent(dark, family), palette.secondary, palette.canvas).forEach { ColorSample(it, size) }
  }
}

@Composable
private fun ColorSample(
  color: Color,
  size: Dp,
) {
  val line = ClawTheme.colors.border
  Box(Modifier.size(size).drawBehind { drawCircle(line, radius = this.size.minDimension / 2 + 1.dp.toPx()) }.background(color, CircleShape))
}

internal fun appearanceAccentName(argb: Long?): String =
  when (argb?.let(appearanceAccentPalette::indexOf)) {
    null -> nativeString("Theme default")
    0 -> nativeString("Yellow")
    1 -> nativeString("Red")
    2 -> nativeString("Coral")
    3 -> nativeString("Amber")
    4 -> nativeString("Mint")
    5 -> nativeString("Teal")
    6 -> nativeString("Blue")
    7 -> nativeString("Violet")
    8 -> nativeString("Pink")
    else -> checkNotNull(appearanceAccentPreferenceValue(argb)).uppercase()
  }

// Literal lookups keep every mode visible to the phone localization extractor.
internal fun appearanceThemeSummary(mode: AppearanceThemeMode): String =
  when (mode) {
    AppearanceThemeMode.System -> nativeString("System")
    AppearanceThemeMode.Dark -> nativeString("Dark")
    AppearanceThemeMode.Light -> nativeString("Light")
  }
