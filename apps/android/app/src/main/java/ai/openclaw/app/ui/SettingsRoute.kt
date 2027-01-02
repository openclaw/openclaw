package ai.openclaw.app.ui

import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.ui.design.ClawIcons
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Language
import androidx.compose.ui.graphics.vector.ImageVector

internal enum class SettingsCategory(
  val title: NativeText,
) {
  Phone(nativeText("This phone")),
  OpenClaw(nativeText("OpenClaw")),
  Security(nativeText("Security")),
  Tools(nativeText("Tools")),
  Configuration(nativeText("Configuration")),
  Workspace(nativeText("Workspace")),
  About(nativeText("About")),
}

internal enum class SettingsRoute(
  val title: NativeText,
  val icon: ImageVector,
  val category: SettingsCategory?,
) {
  Home(nativeText("Settings"), ClawIcons.Settings, null),
  Profile(nativeText("Profile"), ClawIcons.Profile, SettingsCategory.Phone),
  Chat(nativeText("Chat"), ClawIcons.Chat, SettingsCategory.Phone),
  FollowUps(nativeText("Follow-ups"), ClawIcons.Chat, SettingsCategory.Phone),
  Verbosity(nativeText("Verbosity"), ClawIcons.Chat, SettingsCategory.Phone),
  EndPullShortcut(nativeText("Swipe up shortcut"), ClawIcons.Chat, SettingsCategory.Phone),
  Voice(nativeText("Voice & Talk"), ClawIcons.Mic, SettingsCategory.Phone),
  Agents(nativeText("Agents"), ClawIcons.Agents, SettingsCategory.Workspace),
  ProvidersModels(nativeText("Providers & models"), ClawIcons.Providers, SettingsCategory.Configuration),
  Approvals(nativeText("Command approvals"), ClawIcons.Approvals, SettingsCategory.Security),
  CronJobs(nativeText("Automations"), ClawIcons.Automations, SettingsCategory.Workspace),
  Usage(nativeText("Usage"), ClawIcons.Usage, SettingsCategory.Workspace),
  Skills(nativeText("Skills"), ClawIcons.Skills, SettingsCategory.Tools),
  Plugins(nativeText("Plugins"), ClawIcons.Plugins, SettingsCategory.Tools),
  SystemAgent(nativeText("Setup assistant"), ClawIcons.OpenClaw, SettingsCategory.OpenClaw),
  NodesDevices(nativeText("Nodes & devices"), ClawIcons.Devices, SettingsCategory.Security),
  Channels(nativeText("Channels"), ClawIcons.Channels, SettingsCategory.Configuration),
  Terminal(nativeText("Terminal"), ClawIcons.Terminal, SettingsCategory.Workspace),
  Desktop(nativeText("Desktop"), ClawIcons.Desktop, SettingsCategory.Workspace),
  Notifications(nativeText("Notifications"), ClawIcons.Notifications, SettingsCategory.Phone),
  PhoneCapabilities(nativeText("Phone permissions"), ClawIcons.Permissions, SettingsCategory.Phone),
  General(nativeText("General"), ClawIcons.Settings, SettingsCategory.Phone),
  Language(nativeText("App language"), Icons.Default.Language, SettingsCategory.Phone),
  Gateway(nativeText("Gateway"), ClawIcons.Gateway, SettingsCategory.OpenClaw),
  GatewayConnection(nativeText("Connection"), ClawIcons.Gateway, SettingsCategory.OpenClaw),
  SignOut(nativeText("Sign out"), ClawIcons.Gateway, SettingsCategory.OpenClaw),
  GatewayAccess(nativeText("Gateway access"), ClawIcons.Gateway, SettingsCategory.OpenClaw),
  Security(nativeText("Security"), ClawIcons.Permissions, SettingsCategory.OpenClaw),
  Appearance(nativeText("Appearance"), ClawIcons.Appearance, SettingsCategory.Phone),
  ThemeFamily(nativeText("Theme family"), ClawIcons.Appearance, SettingsCategory.Phone),
  TextSize(nativeText("Text size"), ClawIcons.Appearance, SettingsCategory.Phone),
  ThemeSync(nativeText("Theme sync"), ClawIcons.Appearance, SettingsCategory.Phone),
  Advanced(nativeText("Advanced"), ClawIcons.Settings, SettingsCategory.Configuration),
  Health(nativeText("Health & logs"), ClawIcons.Health, SettingsCategory.Configuration),
  About(nativeText("About"), ClawIcons.About, SettingsCategory.About),
  GatewayUpdate(nativeText("Gateway update"), ClawIcons.Gateway, SettingsCategory.About),
  Licenses(nativeText("Licenses"), ClawIcons.Licenses, SettingsCategory.About),
  ;

  fun isAvailable(desktopObserveAvailable: Boolean): Boolean = this != Desktop || desktopObserveAvailable
}
