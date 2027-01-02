package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayModelProviderSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayProviderAccess
import ai.openclaw.app.GatewayProviderSignInMethod
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.providerPriority
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

internal class ChatProviderAccount(
  val provider: String,
  val name: String,
  val detail: String,
)

internal fun chatProviderAccounts(
  providers: List<GatewayModelProviderSummary>,
  methods: List<GatewayProviderSignInMethod>,
  catalog: List<GatewayModelSummary>,
): List<ChatProviderAccount> {
  val connected =
    providers.filter { it.accounts.isNotEmpty() }.map { provider ->
      val hosted = provider.accounts.all { it.access == GatewayProviderAccess.HostSignIn }
      val runtime = catalog.firstOrNull { it.provider.equals(provider.id, ignoreCase = true) && it.runtimeName != null }?.runtimeName
      val detail =
        when {
          provider.status in setOf("missing", "expired") -> nativeString("Sign-in needed")
          hosted && runtime != null -> runtime
          else -> nativeString("Connected")
        }
      ChatProviderAccount(provider.id, provider.displayName, detail)
    }
  val known = connected.map { it.provider.lowercase() }.toSet()
  val names = providers.associate { it.id.lowercase() to it.displayName }
  val offered =
    methods.distinctBy { it.provider.lowercase() }.filter { it.provider.lowercase() !in known }.map { method ->
      val name = names[method.provider.lowercase()] ?: method.providerName ?: providerDisplayName(method.provider)
      ChatProviderAccount(method.provider, name, nativeString("Sign in"))
    }
  return connected.sortedWith(accountOrder) + offered.sortedWith(accountOrder)
}

private val accountOrder = compareBy<ChatProviderAccount>({ providerPriority(it.provider) }, { it.name.lowercase() })

@Composable
internal fun ChatProviderAccountsPage(
  accounts: List<ChatProviderAccount>,
  canSignIn: Boolean,
  loading: Boolean,
  errorText: String?,
  onRetry: () -> Unit,
  onOpen: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 8.dp, end = 8.dp, bottom = 16.dp)) {
    if (errorText != null) {
      ClawStatusStrip(
        errorText,
        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
    when {
      accounts.isEmpty() && loading -> {
        ClawLoadingState(nativeString("Loading providers"))
      }

      accounts.isEmpty() -> {
        ClawEmptyState(nativeString("No sign-in methods available"))
      }

      else -> {
        accounts.forEach { account ->
          ClawRow(
            title = account.name,
            detail = account.detail,
            horizontalPadding = 16.dp,
            leading = { ProviderBrandIcon(account.provider, size = 19.dp) },
            onClick = { onOpen(account.provider) }.takeIf { canSignIn },
          )
        }
      }
    }
    if (!canSignIn) {
      Text(
        nativeString("Only admins can change access."),
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}
