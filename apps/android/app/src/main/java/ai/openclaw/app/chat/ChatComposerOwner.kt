package ai.openclaw.app.chat

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import java.util.UUID

/** Identifies the gateway chat that owns transient composer state and async results. */
internal data class ChatComposerOwner(
  val gatewayStableId: String?,
  val agentId: String,
  val sessionKey: String,
  val routingVerified: Boolean = true,
) {
  fun agentDisplayName(agents: List<GatewayAgentSummary>): String? {
    if (!routingVerified) return null
    return agents
      .firstOrNull { it.id == agentId }
      ?.name
      ?.trim()
      ?.takeIf { it.isNotEmpty() } ?: agentId
  }
}

/**
 * Key of a chat started on this phone. It is final from the start: the Gateway creates the conversation
 * under it with the first message, so the queue never has to move to another destination.
 */
internal fun newLocalChatKey(agentId: String): String = "agent:$agentId:android-${UUID.randomUUID()}"

internal fun isLocalChatKey(sessionKey: String): Boolean = resolveAgentIdFromMainSessionKey(sessionKey)?.let { sessionKey.startsWith("agent:$it:android-") } == true

internal fun isUnsavedLocalChat(
  sessionKey: String,
  session: ChatSessionEntry?,
): Boolean = isLocalChatKey(sessionKey) && session?.sessionId == null

/** Last routing owner proven for one gateway, retained while that gateway reconnects. */
internal data class GatewayDefaultAgentOwner(
  val gatewayStableId: String,
  val agentId: String,
)

internal fun resolveGatewayDefaultAgentId(
  gatewayStableId: String?,
  gatewayDefaultAgentId: String?,
  lastVerifiedOwner: GatewayDefaultAgentOwner?,
): String? =
  gatewayDefaultAgentId?.trim()?.takeIf { it.isNotEmpty() }
    ?: lastVerifiedOwner
      ?.takeIf { it.gatewayStableId == gatewayStableId }
      ?.agentId

internal fun resolveChatComposerOwner(
  gatewayStableId: String?,
  gatewayDefaultAgentId: String?,
  lastVerifiedOwner: GatewayDefaultAgentOwner? = null,
  sessionKey: String,
  mainSessionKey: String,
): ChatComposerOwner {
  val effectiveSessionKey = sessionKey.trim().ifEmpty { mainSessionKey.trim().ifEmpty { "main" } }
  val explicitAgentId = resolveAgentIdFromMainSessionKey(effectiveSessionKey)
  val effectiveDefaultAgentId = resolveGatewayDefaultAgentId(gatewayStableId, gatewayDefaultAgentId, lastVerifiedOwner)
  return ChatComposerOwner(
    gatewayStableId = gatewayStableId,
    agentId = explicitAgentId ?: effectiveDefaultAgentId ?: "main",
    sessionKey = effectiveSessionKey,
    routingVerified = explicitAgentId != null || effectiveDefaultAgentId != null,
  )
}

/** Returns an owner only when routing can be proven from the session key or gateway hello. */
internal fun resolveChatComposerRoutingOwner(
  gatewayStableId: String?,
  gatewayDefaultAgentId: String?,
  sessionKey: String,
  mainSessionKey: String,
): ChatComposerOwner? =
  resolveChatComposerOwner(
    gatewayStableId = gatewayStableId,
    gatewayDefaultAgentId = gatewayDefaultAgentId,
    sessionKey = sessionKey,
    mainSessionKey = mainSessionKey,
  ).takeIf { it.routingVerified }
