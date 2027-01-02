package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull

/** What the Gateway says about one chat before its web page opens. */
internal enum class SessionPageAccess { Open, Missing, Denied }

/** Only an explicit answer blocks the page. A timeout or an older Gateway leaves the page to report its own state. */
internal suspend fun readSessionPageAccess(describe: suspend () -> String): SessionPageAccess =
  try {
    val session = Json.parseToJsonElement(describe()).asObjectOrNull()?.get("session")
    if (session == JsonNull) SessionPageAccess.Missing else SessionPageAccess.Open
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (rejected: GatewayRequestRejected) {
    if (rejected.gatewayError.code == "FORBIDDEN") SessionPageAccess.Denied else SessionPageAccess.Open
  } catch (_: Exception) {
    SessionPageAccess.Open
  }
