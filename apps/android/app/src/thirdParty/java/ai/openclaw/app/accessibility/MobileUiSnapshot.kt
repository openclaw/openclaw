package ai.openclaw.app.accessibility

import android.graphics.Rect
import java.security.MessageDigest

data class MobileUiSnapshot(
  val id: String,
  val capturedAtMs: Long,
  val packageName: String?,
  val windowTitle: String?,
  val nodes: List<MobileUiNode>,
)

data class MobileUiNode(
  val ref: String,
  val parentRef: String?,
  val role: String,
  val text: String?,
  val contentDescription: String?,
  val viewId: String?,
  val boundsInScreen: Rect,
  val clickable: Boolean,
  val editable: Boolean,
  val scrollable: Boolean,
  val enabled: Boolean,
  val focused: Boolean,
  // Null when the node does not expose a checkable state, so a toggle that only flips `checked`
  // still changes the visible-content digest.
  val checked: Boolean? = null,
  val stateDescription: String? = null,
  val actions: List<String>,
)

internal fun MobileUiSnapshot.visibleContentDigest(): String {
  val canonical = StringBuilder()
  canonical.appendCanonical(packageName)
  canonical.appendCanonical(windowTitle)
  nodes.forEach { node ->
    val bounds = node.boundsInScreen
    if (bounds.width() <= 0 || bounds.height() <= 0) return@forEach
    canonical.appendCanonical(node.role)
    canonical.appendCanonical(node.text)
    canonical.appendCanonical(node.contentDescription)
    canonical.appendCanonical(node.viewId)
    canonical.appendCanonical(bounds.left.toString())
    canonical.appendCanonical(bounds.top.toString())
    canonical.appendCanonical(bounds.right.toString())
    canonical.appendCanonical(bounds.bottom.toString())
    canonical.appendCanonical(node.clickable.toString())
    canonical.appendCanonical(node.editable.toString())
    canonical.appendCanonical(node.scrollable.toString())
    canonical.appendCanonical(node.enabled.toString())
    canonical.appendCanonical(node.focused.toString())
    // Checkbox/switch toggles often keep identical label, bounds and actions; without these the
    // digest would report an unchanged screen and let a stale coordinate tap through.
    canonical.appendCanonical(node.checked?.toString())
    canonical.appendCanonical(node.stateDescription)
    node.actions.forEach(canonical::appendCanonical)
  }
  return MessageDigest
    .getInstance("SHA-256")
    .digest(canonical.toString().toByteArray(Charsets.UTF_8))
    .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
}

private fun StringBuilder.appendCanonical(value: String?) {
  if (value == null) {
    append("-1;")
    return
  }
  append(value.length).append(':').append(value).append(';')
}
