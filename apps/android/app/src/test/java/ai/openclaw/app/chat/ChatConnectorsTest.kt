package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

class ChatConnectorsTest {
  private val github = ChatConnector("github", allowedByDefault = true, tools = emptyList(), needsSignIn = false)

  @Test
  fun choicesForOneToolLeaveSiblingsAndOtherSettingsAlone() {
    val current = Json.parseToJsonElement("""{"webSearch":false,"mcpToolsDeny":{"github":["search"],"drive":["delete"]}}""").jsonObject

    val issuesOff = current.withTool("github", "issues", allowed = false)
    assertEquals(Json.parseToJsonElement("""{"webSearch":false,"mcpToolsDeny":{"github":["search","issues"],"drive":["delete"]}}"""), issuesOff)
    assertEquals(current, issuesOff.withTool("github", "issues", allowed = true))

    val connectorOff = current.withConnector(github, allowed = false)
    assertEquals(false, connectorOff.connectorAllowed(github))
    assertEquals("Turning the connector back on keeps its tool choices", current, connectorOff.withConnector(github, allowed = true))
    assertNull("Matching the Gateway leaves nothing behind", null.withConnector(github, allowed = false).withConnector(github, allowed = true))
  }

  @Test
  fun failedReadIsNeverAnEmptyList() =
    runTest {
      val config = """{"runtimeConfig":{"mcp":{"servers":{"github":{"auth":"oauth"},"drive":{"enabled":false}}}}}"""

      suspend fun read(answer: (String) -> String) = readChatConnectors("main", "main") { method, _ -> answer(method) }

      assertEquals(ChatConnectorCatalog.Failed, read { throw IOException("offline") })
      assertEquals(ChatConnectorCatalog.NoAccess, read { throw GatewayRequestRejected(ErrorShape("FORBIDDEN", "missing scope")) })
      assertEquals(ChatConnectorCatalog.Ready(emptyList(), toolsLoaded = true), read { "{}" })
      assertEquals(
        ChatConnectorCatalog.Ready(
          listOf(github.copy(needsSignIn = true), ChatConnector("drive", false, emptyList(), false)),
          toolsLoaded = false,
        ),
        read { method ->
          when (method) {
            "config.get" -> config
            "mcp.authStatus" -> """{"servers":[{"serverName":"github","state":"requires-authorization"}]}"""
            else -> throw IOException("tools unavailable")
          }
        },
      )
    }

  @Test
  fun signInShowsTheRealSiteAndRefusesDisguisedLinks() {
    fun request(url: String) = parseChatConnectorSignIn(Json.parseToJsonElement("""{"mcpConnect":{"serverName":"github","authorizationUrl":"$url"}}"""))

    assertEquals("github.com", request("https://github.com/login/oauth/authorize?client_id=1")?.domain)
    assertNull(request("https://github.com@evil.example/login"))
    assertNull(request("javascript:alert(1)"))
  }
}
