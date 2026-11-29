package ai.openclaw.app

import android.content.Context
import androidx.browser.customtabs.CustomTabsClient
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The default browser, when its Auth Tab can hand a sign-in redirect back to the app that opened it. */
internal fun authTabBrowser(context: Context): String? =
  CustomTabsClient
    .getPackageName(context, null)
    ?.takeIf { CustomTabsClient.isAuthTabSupported(context, it) }

internal data class ProviderAppRedirect(
  val stepId: String,
  val url: String,
  val scheme: String,
)

/**
 * A sign-in page that redirects to a private-use URI scheme (RFC 8252 section 7.1) comes back to the app
 * that opened it, so the app answers the step and nothing is typed.
 */
internal fun providerAppRedirect(step: JsonObject): ProviderAppRedirect? {
  if (step["type"]?.jsonPrimitive?.content != "text" || step["executor"]?.jsonPrimitive?.content == "gateway") return null
  val url = step["externalUrl"]?.jsonPrimitive?.content ?: return null
  val redirect = url.toHttpUrlOrNull()?.queryParameter("redirect_uri") ?: return null
  val scheme = redirect.substringBefore(':', "")
  if ('.' !in scheme) return null
  return ProviderAppRedirect(step.getValue("id").jsonPrimitive.content, url, scheme)
}
