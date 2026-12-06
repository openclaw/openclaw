package ai.openclaw.app.gateway

import okhttp3.Request

/** One credential composer for Gateway-owned HTTP resources. */
internal object GatewayHttpAuthorization {
  const val capability = "gateway-http-authorization-v1"
  const val header = "X-OpenClaw-Gateway-Authorization"

  fun readRequests(
    request: Request,
    credentials: List<String>,
    dedicatedHeaderAvailable: Boolean,
    preserveProxyAuthorization: Boolean,
  ): List<Request> {
    val configured = request.header("Authorization")
    if (configured != null && !configured.startsWith("Bearer ", ignoreCase = true) && dedicatedHeaderAvailable && credentials.isNotEmpty()) {
      return credentials.distinct().map { request.newBuilder().header(header, "Bearer $it").build() }
    }
    return buildList {
      if (configured != null || credentials.isEmpty()) add(request)
      if (!preserveProxyAuthorization) {
        credentials.distinct().forEach { credential ->
          if (configured != "Bearer $credential") add(request.newBuilder().header("Authorization", "Bearer $credential").build())
        }
      }
    }
  }
}
