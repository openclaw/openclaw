package ai.openclaw.wear

import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearProtocol
import com.google.android.gms.wearable.CapabilityInfo
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService
import kotlinx.coroutines.runBlocking

class WearProxyListenerService : WearableListenerService() {
  override fun onCapabilityChanged(capabilityInfo: CapabilityInfo) {
    if (capabilityInfo.name != WearProtocol.PHONE_CAPABILITY) return
    val phones = capabilityInfo.nodes.map { WearReachablePhoneNode(id = it.id, isNearby = it.isNearby) }
    val preferredNodeId = selectReachablePhoneNodeId(phones)
    val proxyClient = (application as? WearApplication)?.proxyClient ?: return
    proxyClient.updatePreferredPhoneNodeId(preferredNodeId, ambiguous = preferredNodeId == null && phones.isNotEmpty())
  }

  override fun onMessageReceived(messageEvent: MessageEvent) {
    if (messageEvent.path != WearProtocol.RESPONSE_PATH && messageEvent.path != WearProtocol.EVENT_PATH) return
    val app = application as? WearApplication ?: return
    // WearableListenerService callbacks use its background looper. Finish the
    // bounded Data Layer work before returning so Android retains the service.
    runBlocking {
      val event =
        app.proxyClient.handleMessage(
          sourceNodeId = messageEvent.sourceNodeId,
          path = messageEvent.path,
          data = messageEvent.data,
        ) ?: return@runBlocking
      if (event.event == WearEventType.Chat) {
        WearReplyNotifier(applicationContext).show(event, app.isActivityVisible())
      }
    }
  }
}
