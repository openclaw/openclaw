package ai.openclaw.app.ui.design

import ai.openclaw.app.AppearanceThemeFamily
import ai.openclaw.app.R
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal val clawFontFamily =
  FontFamily(
    Font(resId = R.font.manrope_400_regular, weight = FontWeight.Normal),
    Font(resId = R.font.manrope_500_medium, weight = FontWeight.Medium),
    Font(resId = R.font.manrope_600_semibold, weight = FontWeight.SemiBold),
    Font(resId = R.font.manrope_700_bold, weight = FontWeight.Bold),
  )

@Immutable
internal data class ClawColors(
  val canvas: Color,
  val surface: Color,
  val surfaceRaised: Color,
  val surfacePressed: Color,
  val accent: Color,
  val accentSoft: Color,
  val accentBorder: Color,
  val userMessageSurface: Color,
  val border: Color,
  val borderStrong: Color,
  val text: Color,
  val textMuted: Color,
  val textSubtle: Color,
  val primary: Color,
  val primaryText: Color,
  val secondary: Color,
  val success: Color,
  val successSoft: Color,
  val warning: Color,
  val warningSoft: Color,
  val danger: Color,
  val dangerSoft: Color,
  val codeBg: Color,
  val codeText: Color = text,
  val codeBorder: Color = border,
  /** Text, secondary text and icons drawn over [accentSoft] or [userMessageSurface]. */
  val selectedText: Color = text,
  val selectedTextMuted: Color = textMuted,
  val selectedAccent: Color = accent,
  /** Hairline that keeps a [primary] fill visible when it is close to the surface behind it. */
  val primaryEdge: Color = Color.Transparent,
  /** Fill and content of a destructive button. [danger] is the readable text and icon color. */
  val dangerFill: Color = danger,
  val onDangerFill: Color = primaryText,
  /** Outline of a control that floats over the page, such as the composer or a pill. */
  val hairline: Color = border,
  /** Quiet fill for code, tables and diagrams inside a reply. */
  val block: Color = surface,
)

@Immutable
internal data class ClawSpacing(
  val xxxs: Dp = 4.dp,
  val xxs: Dp = 8.dp,
  val xs: Dp = 12.dp,
  val sm: Dp = 16.dp,
  val lg: Dp = 24.dp,
  // Touch target and visible shape are separate: `touchTarget` is the minimum
  // hit area every control keeps, while `control`, `row`, `iconSlot`, and `icon`
  // describe the smaller painted geometry that sits inside it.
  val touchTarget: Dp = 48.dp,
  val control: Dp = 36.dp,
  val row: Dp = 56.dp,
  val iconSlot: Dp = 36.dp,
  val icon: Dp = 24.dp,
  val rowIcon: Dp = 22.dp,
  val pageGutter: Dp = 8.dp,
  val reading: Dp = 18.dp,
)

@Immutable
internal data class ClawRadii(
  val row: Dp = 6.dp,
  val control: Dp = 12.dp,
  val card: Dp = 16.dp,
  val button: Dp = 24.dp,
  val panel: Dp = 22.dp,
  val message: Dp = 22.dp,
  val editor: Dp = 26.dp,
  val sheet: Dp = 28.dp,
  // Full-round for a `control`-height capsule; larger surfaces use `panel`.
  val pill: Dp = 18.dp,
)

/**
 * App text styles kept independent from Material typography names.
 */
@Immutable
internal data class ClawTypography(
  val display: TextStyle,
  val title: TextStyle,
  val section: TextStyle,
  val groupLabel: TextStyle,
  val body: TextStyle,
  val label: TextStyle,
  val caption: TextStyle,
  val captionSmall: TextStyle,
  val mono: TextStyle,
)

// Control UI palette (canvas #0e1015 through accent #ff5c5c). Soft variants stay
// alpha-based so a tint composites correctly over canvas, panel, and row surfaces.
private val ClawDarkColors =
  ClawColors(
    canvas = Color(0xFF0E1015),
    surface = Color(0xFF161920),
    surfaceRaised = Color(0xFF191C24),
    surfacePressed = Color(0xFF1F2330),
    accent = Color(0xFFFF5C5C),
    accentSoft = Color(0x1AFF5C5C),
    accentBorder = Color(0xFFD13C3C),
    userMessageSurface = Color(0xFFFF5C5C).copy(alpha = 0.12f).compositeOver(Color(0xFF0E1015)),
    border = Color(0xFF1E2028),
    borderStrong = Color(0xFF2E3040),
    text = Color(0xFFF4F4F5),
    textMuted = Color(0xFFBCBCC0),
    textSubtle = Color(0xFF8B8B94),
    primary = Color(0xFFD13C3C),
    primaryText = Color(0xFFFFFFFF),
    secondary = Color(0xFF14B8A6),
    success = Color(0xFF22C55E),
    successSoft = Color(0x2622C55E),
    warning = Color(0xFFF59E0B),
    warningSoft = Color(0x26F59E0B),
    danger = Color(0xFFF87171),
    dangerSoft = Color(0x26F87171),
    codeBg = Color(0xFF0A0C10),
  )

// Light mirrors the dark hierarchy on a neutral canvas and keeps the same red
// accent family, so both themes read as one product rather than two designs.
private val ClawLightColors =
  ClawColors(
    canvas = Color(0xFFF7F7F9),
    surface = Color(0xFFFFFFFF),
    surfaceRaised = Color(0xFFFFFFFF),
    surfacePressed = Color(0xFFEFEFF3),
    accent = Color(0xFFC23434),
    accentSoft = Color(0x1AC23434),
    accentBorder = Color(0xFFA32C2C),
    userMessageSurface = Color(0x26C23434).compositeOver(Color(0xFFF7F7F9)),
    border = Color(0xFFE4E4EA),
    borderStrong = Color(0xFFCFCFD8),
    text = Color(0xFF101014),
    textMuted = Color(0xFF52525B),
    textSubtle = Color(0xFF787885),
    primary = Color(0xFFC23434),
    primaryText = Color(0xFFFFFFFF),
    secondary = Color(0xFF0F8F81),
    success = Color(0xFF15803D),
    successSoft = Color(0x2215803D),
    warning = Color(0xFFB45309),
    warningSoft = Color(0x22B45309),
    danger = Color(0xFFB91C1C),
    dangerSoft = Color(0x22B91C1C),
    codeBg = Color(0xFFF1F1F4),
  )

private data class WebThemePalette(
  val canvas: Long,
  val surface: Long,
  val raised: Long,
  val pressed: Long,
  val accent: Long,
  val border: Long,
  val borderStrong: Long,
  val text: Long,
  val muted: Long,
  val primary: Long,
  val primaryText: Long,
  val secondary: Long,
)

private data class WebThemePalettes(
  val dark: WebThemePalette,
  val light: WebThemePalette,
)

private val webThemePalettes =
  mapOf(
    AppearanceThemeFamily.Knot to
      WebThemePalettes(
        dark = WebThemePalette(0xFF080808, 0xFF111113, 0xFF141416, 0xFF1A1A1E, 0xFFE5243B, 0xFF202026, 0xFF303038, 0xFFC6C6CB, 0xFF8A8A94, 0xFFD92A3F, 0xFFFAFAFA, 0xFFB8BDC4),
        light = WebThemePalette(0xFFF9F9FB, 0xFFF2F2F5, 0xFFFFFFFF, 0xFFEAEAEF, 0xFFC41E30, 0xFFE2E2E8, 0xFFCCCCD4, 0xFF3A3A42, 0xFF68676F, 0xFFC41E30, 0xFFFFFFFF, 0xFF5A626E),
      ),
    AppearanceThemeFamily.Dash to
      WebThemePalettes(
        dark = WebThemePalette(0xFF1A1210, 0xFF221A16, 0xFF28201C, 0xFF302822, 0xFFCF8B4D, 0xFF362A1C, 0xFF4C3E2C, 0xFFD8C8B8, 0xFFA18F80, 0xFFCF8B4D, 0xFF1A1210, 0xFFDCB878),
        light = WebThemePalette(0xFFF7F2EC, 0xFFF0E8E0, 0xFFFFFFFF, 0xFFE8DDD2, 0xFF8A512C, 0xFFDDD0C2, 0xFFC8B8A6, 0xFF4A3828, 0xFF725D4D, 0xFF8A512C, 0xFFFFFFFF, 0xFF7D6027),
      ),
    AppearanceThemeFamily.Absolutely to
      WebThemePalettes(
        dark = WebThemePalette(0xFF1C1C1A, 0xFF232320, 0xFF292825, 0xFF302F2B, 0xFFD97757, 0xFF2E2C27, 0xFF3D3A33, 0xFFE4DFD4, 0xFFABA498, 0xFFD97757, 0xFF241F1B, 0xFFB8926A),
        light = WebThemePalette(0xFFFAF9F5, 0xFFF3F1E9, 0xFFFFFFFF, 0xFFEDEAE0, 0xFFA8452A, 0xFFE3DFD2, 0xFFCDC7B6, 0xFF3D3A33, 0xFF6B655B, 0xFFA8452A, 0xFFFFFFFF, 0xFF8A6A44),
      ),
    AppearanceThemeFamily.Tide to
      WebThemePalettes(
        dark = WebThemePalette(0xFF10151B, 0xFF161D25, 0xFF1B232C, 0xFF212B36, 0xFF5AB6D8, 0xFF222C37, 0xFF33414F, 0xFFC9D2DA, 0xFF9DABB9, 0xFF5AB6D8, 0xFF0B1116, 0xFF7F9BB5),
        light = WebThemePalette(0xFFF7F9FB, 0xFFEEF2F7, 0xFFFFFFFF, 0xFFE8EDF2, 0xFF1F6F8F, 0xFFDFE5EC, 0xFFC5CFD9, 0xFF333C45, 0xFF5F6B76, 0xFF1F6F8F, 0xFFFFFFFF, 0xFF3D6D88),
      ),
    AppearanceThemeFamily.Beacon to
      WebThemePalettes(
        dark = WebThemePalette(0xFF000000, 0xFF0A0A0A, 0xFF141414, 0xFF1C1C1C, 0xFFFFC233, 0xFF4A4A4A, 0xFF6E6E6E, 0xFFFFFFFF, 0xFFC9C9C9, 0xFFFFC233, 0xFF000000, 0xFF8ECDFF),
        light = WebThemePalette(0xFFFFFFFF, 0xFFF4F4F4, 0xFFFFFFFF, 0xFFEDEDED, 0xFF6E4A00, 0xFF8A8A8A, 0xFF5A5A5A, 0xFF000000, 0xFF3A3A3A, 0xFF6E4A00, 0xFFFFFFFF, 0xFF09428D),
      ),
    AppearanceThemeFamily.Phosphor to
      WebThemePalettes(
        dark = WebThemePalette(0xFF0A0F0A, 0xFF0E150E, 0xFF121A12, 0xFF18221A, 0xFF4ADE80, 0xFF1D291F, 0xFF2C3D2F, 0xFFCFE0CF, 0xFF93AC95, 0xFF4ADE80, 0xFF07120A, 0xFF8FD6A5),
        light = WebThemePalette(0xFFF4F7F4, 0xFFECF1EC, 0xFFFFFFFF, 0xFFE4EBE5, 0xFF10693A, 0xFFDBE4DC, 0xFFBFCDC1, 0xFF2A352B, 0xFF566B58, 0xFF10693A, 0xFFFFFFFF, 0xFF2F6B47),
      ),
    AppearanceThemeFamily.Crt to
      WebThemePalettes(
        dark = WebThemePalette(0xFF090A09, 0xFF0D0F0D, 0xFF111412, 0xFF171B18, 0xFF3AFF7D, 0xFF202521, 0xFF303833, 0xFFC2CAC3, 0xFF90A094, 0xFF3AFF7D, 0xFF052B12, 0xFFFFCF5C),
        light = WebThemePalette(0xFFF5F5F4, 0xFFECECEA, 0xFFFFFFFF, 0xFFE3E4E1, 0xFF0A612B, 0xFFDCDEDB, 0xFFC0C5BF, 0xFF343A34, 0xFF5B655C, 0xFF0A612B, 0xFFFFFFFF, 0xFF7A5D10),
      ),
    AppearanceThemeFamily.Manuscript to
      WebThemePalettes(
        dark = WebThemePalette(0xFF211E18, 0xFF262218, 0xFF2A271F, 0xFF363126, 0xFF8FA8E0, 0xFF3B3527, 0xFF4F4732, 0xFFD8D0BC, 0xFFAB9F84, 0xFF8FA8E0, 0xFF101C33, 0xFFCFA85E),
        light = WebThemePalette(0xFFF6F1E4, 0xFFEFE8D6, 0xFFFDFBF3, 0xFFE7DDC4, 0xFF31549B, 0xFFDDD2B8, 0xFFC0B28A, 0xFF322D22, 0xFF6A604E, 0xFF31549B, 0xFFFFFFFF, 0xFF7D6118),
      ),
    AppearanceThemeFamily.Rose to
      WebThemePalettes(
        dark = WebThemePalette(0xFF191724, 0xFF1D1B2A, 0xFF1F1D2E, 0xFF26233A, 0xFFEBBCBA, 0xFF29263C, 0xFF3D3958, 0xFFD5D2EB, 0xFF9793B0, 0xFFEBBCBA, 0xFF3F2224, 0xFFF6C177),
        light = WebThemePalette(0xFFFAF4ED, 0xFFF5ECE2, 0xFFFFFAF3, 0xFFEEE3D5, 0xFF9C4F66, 0xFFE3D9CB, 0xFFC8BBA7, 0xFF3E3857, 0xFF665D87, 0xFF9C4F66, 0xFFFFFFFF, 0xFF286983),
      ),
    AppearanceThemeFamily.Miami to
      WebThemePalettes(
        dark = WebThemePalette(0xFF140F1E, 0xFF181226, 0xFF1C1530, 0xFF251B40, 0xFFF472B6, 0xFF2C2150, 0xFF453471, 0xFFCFC7E8, 0xFF968BBD, 0xFFF472B6, 0xFF3C0A24, 0xFF5FD7E8),
        light = WebThemePalette(0xFFF7F3F6, 0xFFF1E9F0, 0xFFFEFCFE, 0xFFE6DBE4, 0xFFB0246F, 0xFFE2D7E0, 0xFFC4B4C2, 0xFF3C3244, 0xFF6B5F74, 0xFFB0246F, 0xFFFFFFFF, 0xFF0F6F7D),
      ),
  )

private fun familyColors(
  dark: Boolean,
  family: AppearanceThemeFamily,
): ClawColors {
  val base = if (dark) ClawDarkColors else ClawLightColors
  val palettes = webThemePalettes[family] ?: return base
  val palette = if (dark) palettes.dark else palettes.light
  val canvas = Color(palette.canvas)
  val accent = Color(palette.accent)
  return base.copy(
    canvas = canvas,
    surface = Color(palette.surface),
    surfaceRaised = Color(palette.raised),
    surfacePressed = Color(palette.pressed),
    accent = accent,
    accentSoft = accent.copy(alpha = if (dark) 0.12f else 0.10f),
    accentBorder = accent.copy(alpha = if (dark) 0.55f else 0.65f),
    userMessageSurface = accent.copy(alpha = if (dark) 0.12f else 0.15f).compositeOver(canvas),
    border = Color(palette.border),
    borderStrong = Color(palette.borderStrong),
    text = Color(palette.text),
    textMuted = Color(palette.muted),
    textSubtle = Color(palette.muted).copy(alpha = 0.82f),
    primary = Color(palette.primary),
    primaryText = Color(palette.primaryText),
    secondary = Color(palette.secondary),
    codeBg = canvas,
    codeText = Color(palette.text),
    codeBorder = Color(palette.border),
  )
}

internal fun clawColorsForTheme(
  dark: Boolean,
  family: AppearanceThemeFamily = AppearanceThemeFamily.Claw,
  accentArgb: Long?,
): ClawColors {
  val base = familyColors(dark = dark, family = family)
  val accent = accentArgb?.let(::Color) ?: return base.readable(dark)
  return base
    .copy(
      accent = accent,
      accentSoft = accent.copy(alpha = if (dark) 0.25f else 0.08f).compositeOver(base.canvas),
      accentBorder = lerp(accent, Color.Black, 0.12f),
      userMessageSurface = accent.copy(alpha = if (dark) 0.12f else 0.15f).compositeOver(base.canvas),
      primary = accent,
      primaryText = inkOn(accent),
    ).readable(dark)
}

private const val MIN_TEXT_CONTRAST = 4.5f
private const val MIN_SHAPE_CONTRAST = 3f

private fun inkOn(fill: Color): Color = if (fill.luminance() > 0.179f) Color.Black else Color.White

private fun contrast(
  first: Color,
  second: Color,
): Float {
  val a = first.luminance() + 0.05f
  val b = second.luminance() + 0.05f
  return maxOf(a, b) / minOf(a, b)
}

/** Moves [color] toward white on dark surfaces, or black on light ones, only as far as text needs on every surface. */
private fun readableOn(
  surfaces: List<Color>,
  dark: Boolean,
  color: Color,
): Color {
  val target = if (dark) Color.White else Color.Black

  fun fits(candidate: Color) = surfaces.all { contrast(candidate, it) >= MIN_TEXT_CONTRAST }
  if (fits(color)) return color
  val steps = 0..255
  val step = steps.firstOrNull { fits(target.copy(alpha = it / 255f).compositeOver(color)) } ?: steps.last
  return target.copy(alpha = step / 255f).compositeOver(color)
}

private fun ClawColors.readable(dark: Boolean): ClawColors {
  val surfaces = listOf(canvas, surface, surfaceRaised, surfacePressed, codeBg)
  val selected = surfaces.map(accentSoft::compositeOver) + userMessageSurface

  fun status(
    color: Color,
    soft: Color,
  ) = readableOn(surfaces.map(soft::compositeOver), dark, color)
  val tint = readableOn(surfaces, dark, accent)
  return copy(
    accent = tint,
    textMuted = readableOn(surfaces, dark, textMuted),
    textSubtle = readableOn(surfaces, dark, textSubtle.compositeOver(canvas)),
    selectedText = readableOn(selected, dark, text),
    selectedTextMuted = readableOn(selected, dark, textMuted),
    selectedAccent = readableOn(selected, dark, accent),
    primaryText = readableOn(listOf(primary), inkOn(primary) == Color.White, primaryText),
    primaryEdge = if (surfaces.any { contrast(primary, it) < MIN_SHAPE_CONTRAST }) tint else Color.Transparent,
    success = status(success, successSoft),
    warning = status(warning, warningSoft),
    danger = status(danger, dangerSoft),
    dangerFill = danger,
    onDangerFill = inkOn(danger),
    hairline = text.copy(alpha = if (dark) 0.13f else 0.09f),
    block = text.copy(alpha = if (dark) 0.06f else 0.04f).compositeOver(canvas),
  )
}

private val LocalClawColors = staticCompositionLocalOf { ClawDarkColors }

internal object ClawTheme {
  val spacing = ClawSpacing()
  val radii = ClawRadii()
  val type = clawTypography(clawFontFamily)

  val colors: ClawColors
    @Composable
    @ReadOnlyComposable
    get() = LocalClawColors.current
}

@Composable
internal fun ClawDesignTheme(
  dark: Boolean = true,
  family: AppearanceThemeFamily = AppearanceThemeFamily.Claw,
  accentArgb: Long? = null,
  content: @Composable () -> Unit,
) {
  val colors = remember(dark, family, accentArgb) { clawColorsForTheme(dark = dark, family = family, accentArgb = accentArgb) }

  CompositionLocalProvider(
    LocalClawColors provides colors,
    // Keep Material controls on the same accessibility floor as Claw controls while
    // their smaller painted geometry stays independent from the hit area.
    LocalMinimumInteractiveComponentSize provides ClawTheme.spacing.touchTarget,
  ) {
    MaterialTheme(
      colorScheme = clawMaterialColorScheme(colors, dark),
      typography = materialTypography(ClawTheme.type),
      shapes = Shapes(),
      content = content,
    )
  }
}

private fun clawTypography(fontFamily: FontFamily): ClawTypography {
  val base =
    TextStyle(
      fontFamily = fontFamily,
      fontWeight = FontWeight.Medium,
      letterSpacing = 0.sp,
      lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
  return ClawTypography(
    display = base.copy(fontWeight = FontWeight.SemiBold, fontSize = 21.sp, lineHeight = 28.1.sp, letterSpacing = (-0.5).sp),
    title = base.copy(fontWeight = FontWeight.SemiBold, fontSize = 21.sp, lineHeight = 27.3.sp, letterSpacing = (-0.5).sp),
    section = base.copy(fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 23.2.sp),
    groupLabel = base.copy(fontWeight = FontWeight.SemiBold, fontSize = 13.sp, lineHeight = 18.9.sp),
    body = base.copy(fontSize = 16.sp, lineHeight = 24.sp),
    label = base.copy(fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 20.sp),
    caption = base.copy(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 18.2.sp),
    captionSmall = base.copy(fontWeight = FontWeight.Normal, fontSize = 12.sp, lineHeight = 16.2.sp),
    mono = base.copy(fontFamily = FontFamily.Monospace, fontSize = 14.sp, lineHeight = 22.sp),
  )
}

private fun materialTypography(type: ClawTypography) =
  Typography().run {
    copy(
      displayMedium = type.display,
      headlineSmall = type.title,
      titleLarge = type.title,
      titleMedium = type.section,
      titleSmall = type.label,
      bodyLarge = type.body,
      bodyMedium = type.label.copy(fontWeight = FontWeight.Medium),
      bodySmall = type.caption,
      labelLarge = type.label,
      labelMedium = type.captionSmall,
      labelSmall = type.captionSmall,
    )
  }

private fun clawMaterialColorScheme(
  colors: ClawColors,
  dark: Boolean,
) = // Material also uses primary for text actions; branded fills supply their Claw color pair.
  (if (dark) darkColorScheme(primary = colors.text) else lightColorScheme(primary = colors.text)).copy(
    onPrimary = colors.canvas,
    primaryContainer = colors.accentSoft,
    onPrimaryContainer = colors.text,
    secondary = colors.secondary,
    onSecondary = if (dark) colors.canvas else colors.primaryText,
    secondaryContainer = colors.accentSoft,
    onSecondaryContainer = colors.text,
    background = colors.canvas,
    onBackground = colors.text,
    surface = colors.surface,
    onSurface = colors.text,
    surfaceVariant = colors.surfaceRaised,
    onSurfaceVariant = colors.textMuted,
    surfaceContainerLowest = if (dark) colors.canvas else colors.surface,
    surfaceContainerLow = colors.surface,
    surfaceContainer = if (dark) colors.surface else colors.canvas,
    surfaceContainerHigh = if (dark) colors.surfaceRaised else colors.surfacePressed,
    surfaceContainerHighest = colors.surfacePressed,
    outline = colors.borderStrong,
    outlineVariant = colors.border,
    scrim = if (dark) Color(0xCC05070B) else Color(0x99101014),
    error = colors.danger,
    onError = colors.onDangerFill,
  )
