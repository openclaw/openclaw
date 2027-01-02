package ai.openclaw.app.ui

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun AboutSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit = {},
) {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current

  @Composable
  fun Link(
    title: String,
    @DrawableRes icon: Int,
    url: String,
  ) = SettingsRow(
    title = title,
    icon = ImageVector.vectorResource(icon),
    trailing = { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new), contentDescription = null, modifier = Modifier.size(19.dp), tint = ClawTheme.colors.textMuted) },
    onClick = { uriHandler.openUri(url) },
  )

  SettingsPage(title = SettingsRoute.About.title.resolveNativeTextResource(), onBack = onBack) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 22.dp),
      horizontalArrangement = Arrangement.spacedBy(18.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Icon(ImageVector.vectorResource(R.drawable.ic_claw_mark), contentDescription = null, modifier = Modifier.size(46.dp), tint = ClawTheme.colors.accent)
      Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = nativeString("OpenClaw"),
          modifier = Modifier.semantics { heading() },
          style = ClawTheme.type.title.copy(lineHeight = 30.5.sp, letterSpacing = 0.sp),
          color = ClawTheme.colors.text,
        )
        Text(
          text = nativeString("Android · \${BuildConfig.VERSION_NAME}", BuildConfig.VERSION_NAME),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp),
          color = ClawTheme.colors.textMuted,
        )
      }
    }
    val copyBuildDetails = nativeString("Copy build details")
    SettingsGroup(nativeString("App")) {
      SettingsRow(
        title = nativeString("Build"),
        modifier = Modifier.semantics { onClick(label = copyBuildDetails, action = null) },
        value = BuildConfig.VERSION_CODE.toString(),
        onClick = {
          context.copyTextWithConfirmation(
            "OpenClaw build",
            aboutBuildDetails(BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, BuildConfig.GIT_COMMIT, BuildConfig.BUILD_TIMESTAMP),
            nativeString("Build details copied"),
          )
        },
      )
      SettingsRow(title = nativeString("Distribution"), value = androidDistributionChannel())
    }
    SettingsGroup { AboutGatewayRow(viewModel, onOpenRoute) }
    SettingsGroup(nativeString("Help")) {
      Link(nativeString("Support"), R.drawable.ic_symbol_help_outline, "https://community.openclaw.ai/")
      Link(nativeString("Website"), R.drawable.ic_symbol_language, "https://openclaw.ai")
      Link(nativeString("Docs"), R.drawable.ic_symbol_menu_book, "https://docs.openclaw.ai")
      SettingsRow(
        title = SettingsRoute.Licenses.title.resolveNativeTextResource(),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_description),
        onClick = { onOpenRoute(SettingsRoute.Licenses) },
      )
    }
    SettingsClosingLine(nativeString("© 2026 OpenClaw Foundation · MIT License"))
  }
}

@Composable
private fun AboutGatewayRow(
  viewModel: MainViewModel,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val gateways by viewModel.pairedGateways.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val version by viewModel.gatewayVersion.collectAsState()
  val update by viewModel.gatewayUpdateAvailable.collectAsState()
  val name = settingsGatewayName(viewModel)
  val runtime = update?.currentVersion ?: version
  val icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns)
  when {
    gateways.isEmpty() && !connected -> {
      SettingsRow(nativeString("Connect a Gateway"), icon = icon, onClick = { onOpenRoute(SettingsRoute.Gateway) })
    }

    !connected -> {
      GatewayOfflineStatus(viewModel) { onOpenRoute(SettingsRoute.Gateway) }
    }

    runtime == null -> {
      SettingsStatus { ClawStatusStrip(nativeString("Waiting for \$gatewayName", name)) }
    }

    else -> {
      SettingsRow(
        title = name,
        icon = icon,
        detail = nativeString("Gateway runtime \$version", runtime),
        value = nativeString("Update available").takeIf { update?.isBehind == true },
        onClick = { onOpenRoute(SettingsRoute.GatewayUpdate) },
      )
    }
  }
}

/** Everything a bug report needs to identify this exact build. */
internal fun aboutBuildDetails(
  versionName: String,
  versionCode: Int,
  gitCommit: String,
  buildTimestamp: String,
): String = listOf("OpenClaw ${versionName.trim()} ($versionCode)", gitCommit.trim(), buildTimestamp.trim()).filter(String::isNotEmpty).joinToString("\n")

internal fun androidDistributionChannel(flavor: String = BuildConfig.FLAVOR): String =
  when (flavor.trim()) {
    "play" -> "Google Play"
    "thirdParty" -> nativeString("Third-party")
    "" -> nativeString("Unknown")
    else -> flavor.trim()
  }
