package ai.openclaw.app

import kotlinx.serialization.json.JsonObject

data class GatewayControlPage(
  val baseUrl: String,
  val tlsFingerprintSha256: String?,
  val connectAuth: ((nonce: String, signedAt: Long) -> JsonObject)? = null,
  val browserFocusAvailable: Boolean = false,
  val legacyAuth: (() -> JsonObject)? = null,
)

data class DesktopCommandPresentation(
  val id: String =
    java.util.UUID
      .randomUUID()
      .toString(),
  val sourceID: String?,
  val open: Boolean,
  val sessionKey: String,
  val agentId: String,
  val page: GatewayControlPage,
  val selectionGeneration: Long,
)
