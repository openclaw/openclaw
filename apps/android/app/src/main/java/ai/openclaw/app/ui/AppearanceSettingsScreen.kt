package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceTextScale
import ai.openclaw.app.AppearanceThemeFamily
import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.appearanceAccentPalette
import ai.openclaw.app.appearanceAccentPreferenceValue
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun AppearanceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val textScale by viewModel.appearanceTextScale.collectAsState()
  val themeMode by viewModel.appearanceThemeMode.collectAsState()
  val themeFamily by viewModel.appearanceThemeFamily.collectAsState()
  val accentArgb by viewModel.appearanceAccentArgb.collectAsState()

  SettingsDetailFrame(subtitle = nativeString("Theme and text size."), route = SettingsRoute.Appearance, onBack = onBack) {
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Theme family"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      AppearanceThemeFamily.entries.chunked(2).forEach { rowFamilies ->
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        ) {
          rowFamilies.forEach { family ->
            AppearanceThemeFamilyCard(
              family = family,
              selected = family == themeFamily,
              onClick = { viewModel.setAppearanceThemeFamily(family) },
              modifier = Modifier.weight(1f),
            )
          }
          if (rowFamilies.size == 1) Spacer(modifier = Modifier.weight(1f))
        }
      }
      Text(
        text = nativeString("Color mode"),
        style = ClawTheme.type.section,
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(top = ClawTheme.spacing.xxs),
      )
      ClawSegmentedControl(
        options = AppearanceThemeMode.entries,
        selected = themeMode,
        onSelect = viewModel::setAppearanceThemeMode,
        optionLabel = ::appearanceThemeSummary,
      )
      Text(
        text = nativeString("Accent color"),
        style = ClawTheme.type.section,
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(top = ClawTheme.spacing.xxs),
      )
      FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
      ) {
        (listOf<Long?>(null) + appearanceAccentPalette).forEach { candidate ->
          AppearanceAccentSwatch(
            argb = candidate,
            previewArgb = candidate ?: themeFamily.previewAccentArgb,
            selected = candidate == accentArgb,
            onClick = { viewModel.setAppearanceAccentArgb(candidate) },
          )
        }
      }
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Text size"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(text = nativeString("Default: 100%. Only on this device."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      ClawSegmentedControl(
        options = AppearanceTextScale.entries,
        selected = textScale,
        onSelect = viewModel::setAppearanceTextScale,
        maxOptionsPerRow = 3,
        optionLabel = { "${it.percent}%" },
      )
    }
  }
}

@Composable
private fun AppearanceThemeFamilyCard(
  family: AppearanceThemeFamily,
  selected: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  Column(
    modifier =
      modifier
        .heightIn(min = 72.dp)
        .clip(shape)
        .background(if (selected) ClawTheme.colors.surfacePressed else ClawTheme.colors.surface)
        .border(1.dp, if (selected) ClawTheme.colors.primary else ClawTheme.colors.borderStrong, shape)
        .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
        .padding(ClawTheme.spacing.xs),
    verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    Row(
      modifier = Modifier.clearAndSetSemantics {},
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        modifier = Modifier.weight(1f),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        listOf(family.previewAccentArgb, family.previewSecondaryArgb, family.previewCanvasArgb).forEach { color ->
          Box(
            modifier =
              Modifier
                .size(13.dp)
                .clip(CircleShape)
                .background(Color(color))
                .border(1.dp, ClawTheme.colors.borderStrong, CircleShape),
          )
        }
      }
      if (selected) {
        SettingsSelectionCheck()
      }
    }
    Text(text = family.displayLabel, style = ClawTheme.type.label, color = ClawTheme.colors.text)
  }
}

internal fun appearanceAccentSwatchDescription(argb: Long?): String =
  listOf(
    nativeString("Accent color"),
    appearanceAccentPreferenceValue(argb)?.uppercase() ?: nativeString("Default"),
  ).joinToString(", ")

@Composable
private fun AppearanceAccentSwatch(
  argb: Long?,
  previewArgb: Long,
  selected: Boolean,
  onClick: () -> Unit,
) {
  IconButton(
    onClick = onClick,
    modifier =
      Modifier
        .size(48.dp)
        .semantics {
          contentDescription = appearanceAccentSwatchDescription(argb)
          this.selected = selected
        },
  ) {
    Box(
      modifier =
        Modifier
          .size(34.dp)
          .clip(CircleShape)
          .background(Color(previewArgb))
          .border(if (selected) 3.dp else 1.dp, if (selected) ClawTheme.colors.text else ClawTheme.colors.borderStrong, CircleShape),
      contentAlignment = Alignment.Center,
    ) {
      if (selected) {
        Icon(
          imageVector = Icons.Default.Check,
          contentDescription = null,
          tint = ClawTheme.colors.canvas,
          modifier = Modifier.size(18.dp),
        )
      }
    }
  }
}

// Literal lookups keep every mode visible to the phone localization extractor.
internal fun appearanceThemeSummary(mode: AppearanceThemeMode): String =
  when (mode) {
    AppearanceThemeMode.System -> nativeString("System")
    AppearanceThemeMode.Dark -> nativeString("Dark")
    AppearanceThemeMode.Light -> nativeString("Light")
  }
