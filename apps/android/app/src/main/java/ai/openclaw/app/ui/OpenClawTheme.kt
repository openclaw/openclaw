package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceTextScale
import ai.openclaw.app.AppearanceThemeFamily
import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.app.Activity
import android.app.UiModeManager
import android.content.Context
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.Density
import androidx.core.graphics.drawable.toDrawable
import androidx.core.view.WindowCompat

internal val LocalResolvedAppearanceIsDark = staticCompositionLocalOf { false }

@Composable
internal fun OpenClawAppTheme(
  prefs: SecurePrefs,
  content: @Composable () -> Unit,
) {
  val themeMode by prefs.appearanceThemeMode.collectAsState()
  val textScale by prefs.appearanceTextScale.collectAsState()
  val themeFamily by prefs.appearanceThemeFamily.collectAsState()
  val savedAccent by prefs.appearanceAccentArgb.collectAsState()
  val gatewayAccent by prefs.gatewayAccentArgb.collectAsState()
  val context = LocalContext.current
  LaunchedEffect(context, themeMode) {
    syncApplicationNightMode(context, themeMode)
  }
  OpenClawTheme(
    themeMode = themeMode,
    textScale = textScale,
    themeFamily = themeFamily,
    accentArgb = savedAccent ?: gatewayAccent,
    content = content,
  )
}

/**
 * App theme wrapper that resolves the requested appearance for system surfaces and child themes.
 */
@Composable
fun OpenClawTheme(
  themeMode: AppearanceThemeMode = AppearanceThemeMode.Dark,
  textScale: AppearanceTextScale = AppearanceTextScale.Standard,
  themeFamily: AppearanceThemeFamily = AppearanceThemeFamily.Claw,
  accentArgb: Long? = null,
  content: @Composable () -> Unit,
) {
  val isDark = themeMode.isDark(systemDark = isSystemInDarkTheme())

  val systemDensity = LocalDensity.current
  val textDensity =
    remember(systemDensity, textScale) {
      // Keep Compose's platform SP conversion and leave DP geometry unchanged.
      if (textScale == AppearanceTextScale.Standard) systemDensity else Density(systemDensity.density, systemDensity.fontScale * textScale.factor)
    }

  OpenClawSystemBarAppearance(lightAppearance = !isDark)

  CompositionLocalProvider(
    LocalResolvedAppearanceIsDark provides isDark,
    LocalDensity provides textDensity,
  ) {
    ClawDesignTheme(dark = isDark, family = themeFamily, accentArgb = accentArgb) {
      OpenClawWindowBackground()
      content()
    }
  }
}

@Composable
private fun OpenClawWindowBackground() {
  val window = (LocalView.current.context as? Activity)?.window ?: return
  val canvas = ClawTheme.colors.canvas.toArgb()
  LaunchedEffect(window, canvas) {
    val style = window.context.obtainStyledAttributes(intArrayOf(android.R.attr.windowIsTranslucent))
    val translucent = style.getBoolean(0, false)
    style.recycle()
    if (!translucent) window.setBackgroundDrawable(canvas.toDrawable())
  }
}

@Composable
internal fun OpenClawSystemBarAppearance(lightAppearance: Boolean) {
  val view = LocalView.current
  if (!view.isInEditMode) {
    SideEffect {
      val window = (view.context as? Activity)?.window ?: return@SideEffect
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = lightAppearance
        isAppearanceLightNavigationBars = lightAppearance
      }
    }
  }
}

internal fun applicationNightModeFor(themeMode: AppearanceThemeMode): Int =
  when (themeMode) {
    AppearanceThemeMode.System -> UiModeManager.MODE_NIGHT_AUTO
    AppearanceThemeMode.Dark -> UiModeManager.MODE_NIGHT_YES
    AppearanceThemeMode.Light -> UiModeManager.MODE_NIGHT_NO
  }

private fun syncApplicationNightMode(
  context: Context,
  themeMode: AppearanceThemeMode,
) {
  context.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(applicationNightModeFor(themeMode))
}
