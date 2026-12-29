package ai.openclaw.wear.shared

import android.content.SharedPreferences
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

enum class OperationTimeout(
  val fallbackMs: Long?,
  val rangeMs: LongRange = 1L..Int.MAX_VALUE.toLong(),
) {
  GatewayConnect(20_000),
  GatewaySocketConnect(10_000),
  GatewaySocketWrite(60_000),
  GatewayPong(30_000),
  GatewayChallenge(2_000),
  GatewayHandshake(12_000),
  TlsProbeConnect(3_000),
  TlsProbeHandshake(10_000),
  DiscoveryDns(3_000),
  GatewayRequest(15_000),
  GatewayHealth(15_000),
  CanvasRefresh(8_000),
  NodeEvent(8_000),
  NodeInvoke(30_000),
  NodeInvokeAck(15_000, 15_000L..120_000L),
  TalkCatalogWarmup(10_000),
  ArtifactTicket(15_000),
  TicketedMedia(20_000),
  PlaybackPreparation(120_000),
  Favicon(8_000),
  InboundImage(20_000),
  PublicImage(6_000),
  LinkPreview(6_000),
  InlineWidget(8_000),
  HttpConnect(10_000),
  HttpRead(10_000),
  HttpWrite(10_000),
  BrowserAdmission(20_000),
  AccessDiscovery(15_000),
  AccessTransfer(300_000),
  AccessTransferPoll(60_000),
  ProviderRedirectRead(10_000, 1L..10_000L),
  ProviderStatus(15_000),
  ProviderAuth(1_560_000),
  SessionDiff(30_000),
  WorkspaceFile(30_000),
  SessionPatch(600_000),
  SkillInstall(120_000),
  SkillInstallResponse(null),
  ChannelProbe(8_000),
  ChatReply(120_000),
  SystemAgentChat(190_000),
  PermissionPrompt(20_000),
  LocationFix(10_000, 1_000L..60_000L),
  LocationAttachment(15_000),
  AccelerometerSample(6_000),
  StepCounterSample(1_200),
  AccessibilityGesture(10_000),
  CameraFinalize(15_000),
  LiveCameraIce(15_000),
  LiveCameraCreate(45_000),
  LiveCameraOffer(45_000),
  LiveCameraClose(8_000),
  MessageSpeech(60_000),
  VoiceSessionCreate(15_000),
  VoiceAppendAudio(8_000),
  VoiceSessionClose(5_000),
  VoiceMarkAck(8_000),
  VoiceAgentTool(15_000),
  VoiceAgentWait(10_000),
  VoiceAgentWaitGrace(5_000),
  VoiceChatSend(30_000),
  VoiceMicReply(45_000),
  VoiceChange(70_000),
  VoiceChangeCleanup(5_000),
  VoiceCancelOutput(5_000),
  VoiceOutputClear(2_000),
  VoiceChatFinal(45_000),
  VoiceHistory(12_000),
  VoiceHistoryRecovery(25_000),
  VoiceReleaseGrace(5_000),
  VoiceReleaseDrain(6_000),
  VoiceOneShot(12_000, 1L..12_000L),
  VoiceChime(2_000),
  VoiceAudioWrite(null),
  VoiceAudioStall(null),
  RenderMath(3_000),
  RenderMermaid(20_000),
  MermaidFrameLoad(15_000),
  MermaidRender(15_000),
  MermaidImageDecode(5_000),
  NotificationReply(5_000, 1L..5_000L),
  NotificationReplyRecovery(1_000, 1L..1_000L),
  WatchPulse(8_000),
  WatchPeerDescribe(8_000),
  WatchChannelReady(3_000),
  WatchChannelRetire(1_000),
  WatchChannelCleanup(2_500),
  WatchRpc(WearProtocol.RPC_REQUEST_TIMEOUT_MILLIS),
  WatchChannelPending(WearProtocol.REALTIME_AUDIO_PENDING_CHANNEL_TIMEOUT_MILLIS),
  WatchNotificationReply(5_000, 1L..5_000L),
  ;

  val key: String get() = name.replaceFirstChar(Char::lowercaseChar)
  val overrideMs: Long? get() = OperationTimeoutSettings.overrides[this]
  val millis: Long get() = overrideMs ?: checkNotNull(fallbackMs)

  fun inheriting(parent: OperationTimeout): Long = overrideMs ?: parent.overrideMs ?: checkNotNull(fallbackMs)

  fun resolve(fallback: Long): Long = overrideMs ?: fallback
}

object OperationTimeoutSettings {
  private const val preferenceKey = "operationTimeoutsMs"

  @Volatile internal var overrides: Map<OperationTimeout, Long> = emptyMap()
    private set
  private lateinit var preferences: SharedPreferences
  private val watchKeys = setOf(OperationTimeout.WatchRpc, OperationTimeout.WatchNotificationReply)
  var keys: List<OperationTimeout> = emptyList()
    private set

  val text: String get() = JsonObject(overrides.mapKeys { it.key.key }.mapValues { JsonPrimitive(it.value) }).toString()

  fun install(
    store: SharedPreferences,
    watch: Boolean,
  ) {
    preferences = store
    keys = OperationTimeout.entries.filter { (it in watchKeys) == watch }
    overrides = parse(store.getString(preferenceKey, null) ?: "{}") ?: emptyMap()
  }

  fun save(text: String): Boolean {
    val next = parse(text) ?: return false
    preferences.edit().putString(preferenceKey, text).apply()
    overrides = next
    return true
  }

  fun parse(text: String): Map<OperationTimeout, Long>? {
    val values = runCatching { Json.parseToJsonElement(text) }.getOrNull() as? JsonObject ?: return null
    return buildMap {
      for ((name, raw) in values) {
        val owner = OperationTimeoutSettings.keys.firstOrNull { it.key == name } ?: return null
        val value = (raw as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: return null
        if (value !in owner.rangeMs) return null
        put(owner, value)
      }
    }
  }
}
