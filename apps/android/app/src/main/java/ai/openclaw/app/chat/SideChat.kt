package ai.openclaw.app.chat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.atomic.AtomicBoolean

/** A saved conversation beside the open chat. Its controller and in-memory outbox end with [release]. */
internal class SideChat(
  val parentSelectionGeneration: Long,
  val owner: ChatComposerOwner,
  val controller: ChatController,
  private val scope: CoroutineScope,
) {
  fun release() = scope.cancel()
}

/** Opens at most one side chat at a time, forked from the chat on screen. */
internal class SideChats(
  private val scope: CoroutineScope,
  private val chat: () -> ChatController,
  private val allowed: () -> Boolean,
  private val createController: (CoroutineScope) -> ChatController,
) {
  private val currentState = MutableStateFlow<SideChat?>(null)
  val current: StateFlow<SideChat?> = currentState.asStateFlow()
  private val opening = AtomicBoolean(false)

  fun canOpen(): Boolean = allowed() && chat().sideChatSource() != null

  suspend fun open(): SideChat? {
    if (currentState.value != null || !opening.compareAndSet(false, true)) return null
    try {
      val parent = chat()
      val source = parent.sideChatSource()?.takeIf { allowed() } ?: return null
      val key = parent.forkSideChat(source) ?: return null
      if (!parent.isCurrentSessionAction(source)) return null
      val childScope = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
      val controller = createController(childScope)
      val owner = ChatComposerOwner(source.gatewayScope?.gatewayId, source.ownerAgentId, key)
      return SideChat(source.selectionGeneration, owner, controller, childScope).also {
        currentState.value = it
        controller.switchSession(key, source.ownerAgentId, rememberSelection = false)
      }
    } finally {
      opening.set(false)
    }
  }

  fun controllerFor(owner: ChatComposerOwner): ChatController? = currentState.value?.takeIf { it.owner == owner }?.controller

  /** Takes [sideChat] off screen. The caller releases it once its last send settles. */
  fun hide(sideChat: SideChat): Boolean = currentState.compareAndSet(sideChat, null)

  fun retire() {
    currentState.value?.takeIf(::hide)?.release()
  }
}
