package ai.openclaw.app.gateway

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.Response

internal class PendingBrowserAuthorization(
  private val target: HttpUrl,
  private val profileName: String,
  private val expectedCookie: String?,
  private val credentialEpoch: String? = null,
  private val current: () -> Boolean,
  private val accepted: () -> Boolean,
  private val cookieHeader: (HttpUrl) -> String?,
  private val receiveCookies: (HttpUrl, List<String>) -> Unit,
  private val returnToPairing: () -> Unit = {},
  private val acceptOperator: suspend (() -> Boolean) -> Boolean,
) : GatewayIngressAuthorization {
  override val pendingBrowserProfile: String get() = profileName

  private val delegate = BrowserSessionAuthorization(target, { url -> if (accepted()) cookieHeader(url) else expectedCookie }, ::isCurrent, receiveCookies)

  override fun deviceCredentialScope(gatewayId: String): String = "$gatewayId.browser.$profileName" + (credentialEpoch?.let { ".$it" } ?: "")

  override suspend fun authorizeUpgrade(request: Request): Request = delegate.authorizeUpgrade(request)

  private fun isCurrent(): Boolean = current() && (accepted() || expectedCookie == cookieHeader(target))

  override suspend fun admitGatewayRole(
    role: String,
    isCurrentNative: () -> Boolean,
  ): Boolean {
    if (!isCurrent() || !isCurrentNative()) return false
    return if (role == "operator") acceptOperator { isCurrent() && isCurrentNative() } else isCurrent() && isCurrentNative()
  }

  override suspend fun onBootstrapPairing(isCurrentNative: () -> Boolean) {
    withContext(Dispatchers.Main.immediate) {
      if (isCurrent() && !accepted() && isCurrentNative()) returnToPairing()
    }
  }

  override fun authorizeHttp(request: Request): Request {
    if (!accepted()) throw GatewayExternalAuthorizationException()
    return delegate.authorizeHttp(request)
  }

  override fun requireCurrent(request: Request) = delegate.requireCurrent(request)

  override fun receiveResponse(response: Response) = delegate.receiveResponse(response)

  override fun mediaHeaders(upgradeHeaders: Map<String, String>): Map<String, String> = delegate.mediaHeaders(upgradeHeaders)

  override fun rejection(response: Response): GatewayExternalAuthorizationException? = delegate.rejection(response)
}
