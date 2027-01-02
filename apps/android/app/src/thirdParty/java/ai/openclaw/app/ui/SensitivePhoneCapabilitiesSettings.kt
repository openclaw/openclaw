package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.accessibility.AccessibilityComponentController
import ai.openclaw.app.accessibility.OpenClawAccessibilityService
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource

/** Offering the service is not permission to use it: "On" appears only after Android connects it. */
@Composable
internal fun FlavorAppControlRow(
  viewModel: MainViewModel,
  onClick: () -> Unit,
) {
  val offered by viewModel.accessibilityControlEnabled.collectAsState()
  val allowed by OpenClawAccessibilityService.isConnected.collectAsState()
  SettingsRow(
    title = nativeString("App control"),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_screen_share),
    value =
      when {
        !offered -> nativeString("Off")
        allowed -> nativeString("On")
        else -> nativeString("Not allowed")
      },
    onClick = onClick,
  )
}

@Composable
internal fun FlavorAppControlPage(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val offered by viewModel.accessibilityControlEnabled.collectAsState()
  val allowed by OpenClawAccessibilityService.isConnected.collectAsState()

  fun offerControl(enabled: Boolean) {
    viewModel.setAccessibilityControlEnabled(enabled)
    AccessibilityComponentController(context).setEnabled(enabled)
  }

  SettingsPage(
    title = nativeString("App control"),
    onBack = onBack,
    footer = {
      if (offered) {
        ClawSecondaryButton(text = nativeString("Done"), onClick = onBack)
      } else {
        ClawTextButton(text = nativeString("Cancel"), onClick = onBack)
        ClawSecondaryButton(
          text = nativeString("Open accessibility settings"),
          onClick = {
            offerControl(true)
            openAccessibilitySettings(context)
          },
        )
      }
    },
  ) {
    if (offered) {
      SettingsGroup {
        SettingsSwitchRow(
          title = nativeString("Control other apps"),
          checked = true,
          onCheckedChange = { offerControl(false) },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_screen_share),
          detail = nativeString("Shown in Android accessibility settings."),
        )
        SettingsRow(
          title = nativeString("Accessibility access"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_verified_user),
          value = if (allowed) nativeString("Granted") else nativeString("Off"),
          onClick = { openAccessibilitySettings(context) },
        )
      }
    } else {
      SettingsPrompt(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_screen_share),
        title = nativeString("Allow control of other apps?"),
        text = nativeString("OpenClaw can see and control other apps’ screens only after you grant accessibility access in Android."),
      )
    }
  }
}

private fun openAccessibilitySettings(context: Context) {
  context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}
