package ai.openclaw.app.chat

/** What the Gateway could say about a message whose confirmation was lost. */
internal enum class ChatDeliveryCheck {
  Delivered,

  /** The conversation does not show it. The Gateway may still be catching up, so this is not a failure. */
  NotFound,
  Unavailable,
}
