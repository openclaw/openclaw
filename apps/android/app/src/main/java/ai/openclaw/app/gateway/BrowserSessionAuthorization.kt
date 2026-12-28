package ai.openclaw.app.gateway

import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.Response

internal class BrowserSessionAuthorization(
  private val origin: HttpUrl,
  private val cookies: (HttpUrl) -> String?,
  private val isCurrent: () -> Boolean,
  private val receiveCookies: (HttpUrl, List<String>) -> Unit = { _, _ -> },
  private val credentialEpoch: String? = null,
) : GatewayIngressAuthorization {
  override fun deviceCredentialScope(gatewayId: String): String = credentialEpoch?.let { "$gatewayId.browser.$it" } ?: gatewayId

  override suspend fun admitGatewayRole(
    role: String,
    isCurrentNative: () -> Boolean,
  ): Boolean = isCurrent() && isCurrentNative()

  override suspend fun authorizeUpgrade(request: Request): Request = authorize(request, requireCookie = true)

  override fun authorizeHttp(request: Request): Request = authorize(request, requireCookie = false)

  private fun authorize(
    request: Request,
    requireCookie: Boolean,
  ): Request {
    requireCurrent(request)
    val builder = request.newBuilder().removeHeader("Cookie")
    val cookie = cookies(request.url)
    if (!cookie.isNullOrBlank()) return builder.header("Cookie", cookie).build()
    if (requireCookie || request.url.encodedPath == origin.encodedPath || cookies(origin).isNullOrBlank()) {
      throw GatewayExternalAuthorizationException()
    }
    return builder.build()
  }

  override fun receiveResponse(response: Response) {
    requireCurrent(response.request)
    receiveCookies(response.request.url, response.headers("Set-Cookie"))
  }

  override fun mediaHeaders(upgradeHeaders: Map<String, String>): Map<String, String> = upgradeHeaders.filterKeys { !it.equals("Cookie", ignoreCase = true) }

  override fun requireCurrent(request: Request) {
    val url = request.url
    if (!isCurrent() || !matchesOrigin(url)) {
      throw GatewayExternalAuthorizationException()
    }
  }

  private fun matchesOrigin(url: HttpUrl): Boolean = url.isHttps && url.host == origin.host && url.port == origin.port

  override fun rejection(response: Response): GatewayExternalAuthorizationException? {
    val redirect = response.header("Location")?.let(response.request.url::resolve)
    val loginRedirect = response.code in 300..399 && redirect != null && !matchesOrigin(redirect)
    val htmlFailure =
      response.code in listOf(401, 403) &&
        response
          .header("Content-Type")
          .orEmpty()
          .substringBefore(';')
          .trim()
          .equals("text/html", true)
    return if (loginRedirect || htmlFailure) GatewayExternalAuthorizationException() else null
  }
}

internal fun HttpUrl.browserSessionOrigin(): String =
  newBuilder()
    .username("")
    .password("")
    .encodedPath("/")
    .query(null)
    .fragment(null)
    .build()
    .toString()
