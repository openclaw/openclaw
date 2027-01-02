package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.webSearchAllowed
import ai.openclaw.app.chat.withWebSearch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatPermissionPickerTest {
  @Test
  fun fullAccessRequiresAdminWhileOtherModesRemainSelectable() {
    assertFalse(canSelectChatPermissionMode(ChatPermissionMode.Full, canSelectFull = false))
    assertTrue(canSelectChatPermissionMode(ChatPermissionMode.Full, canSelectFull = true))
    assertTrue(canSelectChatPermissionMode(ChatPermissionMode.Workspace, canSelectFull = false))
    assertTrue(canSelectChatPermissionMode(null, canSelectFull = false))
  }

  @Test
  fun webSearchChangesOnlyItsOwnChoice() {
    val others = Json.parseToJsonElement("""{"mcpServers":{"github":false},"skills":{"review":true}}""").jsonObject
    val off = others.withWebSearch(false)

    assertFalse(off.webSearchAllowed())
    assertEquals(others, JsonObject(requireNotNull(off) - "webSearch"))
    assertEquals(others, off.withWebSearch(true))
    assertTrue(others.webSearchAllowed())
    assertEquals(null, null.withWebSearch(false).withWebSearch(true))
  }
}
