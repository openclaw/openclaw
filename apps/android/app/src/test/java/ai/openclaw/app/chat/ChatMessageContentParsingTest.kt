package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayCanvasHostRoute
import ai.openclaw.app.gateway.GatewayTlsParams
import ai.openclaw.app.ui.chat.completedToolDisplayName
import ai.openclaw.app.ui.chat.isAudioAttachment
import ai.openclaw.app.ui.chat.isDetachedChatAttachment
import ai.openclaw.app.ui.chat.isVideoAttachment
import ai.openclaw.app.ui.chat.readBoundedWidgetDocument
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatMessageContentParsingTest {
  @Test
  fun pluginRecommendationsKeepTheirPlaceAndRequireACatalogIdentity() {
    val message =
      Json
        .parseToJsonElement(
          """
          {"role":"assistant","content":[
            {"type":"text","text":"GitHub shows what merged."},
            {"type":"clawhub","kind":"plugin","id":"ch_github","name":" GitHub ","official":true,"installed":false},
            {"type":"clawhub","kind":"plugin","id":"github","name":"No catalog identity","official":true,"installed":false},
            {"type":"clawhub","kind":"skill","id":"@studio/notes","name":"Notes","official":true,"installed":false},
            {"type":"text","text":"Diffs compares files."},
            {"type":"clawhub","kind":"plugin","id":"ch_diffs","name":"Diffs","official":true,"installed":true,"pluginId":"diffs"}
          ]}
          """.trimIndent(),
        ).jsonObject

    val content = parseChatMessageContents(message)
    assertEquals(listOf("text", "clawhub", "text", "clawhub"), content.map { it.type })
    assertEquals(
      listOf(ChatPluginRecommendation("ch_github", "GitHub", official = true), ChatPluginRecommendation("ch_diffs", "Diffs", official = true, pluginId = "diffs")),
      content.mapNotNull { it.pluginRecommendation },
    )
  }

  @Test
  fun pluginResultsMustBelongToTheirOwnCall() {
    fun result(viewCall: String) =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolResult","toolCallId":"call-1","toolName":"events","content":"raw","details":{"pluginView":{"type":"plugin_view","pluginId":"calendar","viewId":"day","version":1,"summary":" Two events ","payload":{},"toolCallId":"$viewCall","toolName":"events"}}}""",
        ),
      )?.toolActivity?.pluginResult

    assertEquals(ChatPluginResult("calendar", "Two events"), result("call-1"))
    assertNull(result("call-2"))
  }

  @Test
  fun dispatcherCallsDisplayTheCalledToolWithoutChangingCallIdentity() {
    val cases =
      listOf(
        Triple("web_search", "web_search", "Web Search"),
        Triple("mcp:github:search_issues", "search_issues", "Search Issues"),
        Triple(" openclaw:core:web_search ", "web_search", "Web Search"),
        Triple("client:client:exec", "exec", "Exec"),
        Triple("custom:tool", "custom:tool", "Custom:tool"),
      )
    for ((id, name, title) in cases) {
      val content =
        Json.parseToJsonElement(
          """{"type":"toolCall","id":"call-1","name":" TOOL_CALL ","arguments":{"id":"$id","query":"outer query","args":{"query":"OpenClaw release notes October 2026","token":"hidden"}}}""",
        )
      val tool = checkNotNull(parseChatMessageContent(content)?.toolActivity)
      assertEquals("call-1", tool.toolCallId)
      assertEquals(name, tool.name)
      assertEquals(title, completedToolDisplayName(tool.name))
      assertEquals("query: OpenClaw release notes October 2026", tool.detail)
      assertEquals(Json.parseToJsonElement("""{"query":"OpenClaw release notes October 2026"}"""), tool.arguments)
    }
  }

  @Test
  fun invalidDispatcherIdsKeepTheOriginalDisplayArguments() {
    for (idField in listOf("", "\"id\":\"\",", "\"id\":\" \",", "\"id\":3,", "\"id\":null,", "\"id\":{},", "\"id\":[],")) {
      val tool =
        checkNotNull(
          parseChatMessageContent(
            Json.parseToJsonElement("""{"type":"toolCall","id":"call-1","name":"tool_call","arguments":{$idField"query":"outer query","args":{"query":"no id"}}}"""),
          )?.toolActivity,
        )
      assertEquals("tool_call", tool.name)
      assertEquals("Tool Call", completedToolDisplayName(tool.name))
      assertEquals("query: outer query", tool.detail)
      assertEquals(Json.parseToJsonElement("""{"query":"outer query"}"""), tool.arguments)
    }
  }

  @Test
  fun ordinaryToolsDoNotInterpretDispatcherShapedArguments() {
    for (name in listOf("web_search", "tool_search", "tool_describe")) {
      val tool =
        checkNotNull(
          parseChatMessageContent(
            Json.parseToJsonElement("""{"type":"toolCall","id":"call-1","name":"$name","arguments":{"id":"read","query":"outer query","args":{"path":"README.md"}}}"""),
          )?.toolActivity,
        )
      assertEquals(name, tool.name)
      assertEquals("query: outer query", tool.detail)
      assertEquals(Json.parseToJsonElement("""{"query":"outer query"}"""), tool.arguments)
    }
  }

  @Test
  fun boundedWidgetDocumentReadAcceptsAtMostLimitAndRejectsOverflow() {
    assertArrayEquals(
      byteArrayOf(1, 2),
      readBoundedWidgetDocument(Buffer().write(byteArrayOf(1, 2)), maxBytes = 3),
    )
    assertArrayEquals(
      byteArrayOf(1, 2, 3),
      readBoundedWidgetDocument(Buffer().write(byteArrayOf(1, 2, 3)), maxBytes = 3),
    )
    assertNull(readBoundedWidgetDocument(Buffer().write(byteArrayOf(1, 2, 3, 4)), maxBytes = 3))
  }

  @Test
  fun projectsToolResultsIntoBoundedDisplayActivity() {
    val content =
      Json.parseToJsonElement(
        """{"type":"toolResult","toolCallId":"call-1","name":"read","content":"useful output"}""",
      )

    assertEquals(
      ChatMessageContent(
        type = "toolResult",
        toolActivity = ChatToolActivity("call-1", "read", null, "useful output", false),
      ),
      parseChatMessageContent(content),
    )
  }

  @Test
  fun preservesWebToolNameAndCallIdentityAliases() {
    for (nameKey in listOf("toolName", "tool_name")) {
      for (idKey in listOf("toolUseId", "tool_use_id", "callId")) {
        val parsed =
          parseChatMessageContent(
            Json.parseToJsonElement(
              """{"type":"toolResult","name":" ","toolCallId":" ","$nameKey":"bash","$idKey":"call-1","content":"output"}""",
            ),
          )
        assertEquals(ChatToolActivity("call-1", "bash", null, "output", false), parsed?.toolActivity)
      }
    }
  }

  @Test
  fun browserPresentationRequiresSuccessfulBrowserResultAndCompleteRoute() {
    val host = """{"target":"host","profile":"openclaw","targetId":"t1","title":"Travel checklist","url":"https://example.test/travel"}"""
    val node = """{"target":"node","node":"workstation","profile":"work","targetId":"t2"}"""

    fun parse(
      tab: String,
      name: String = "browser",
      type: String = "toolResult",
      error: Boolean = false,
    ) = parseChatMessageContent(
      Json.parseToJsonElement("""{"type":"$type","toolName":"$name","toolCallId":"browser-1","isError":$error,"details":{"browserTab":$tab},"content":"https://example.test/travel"}"""),
    )?.toolActivity?.browserTab

    assertEquals(ChatBrowserTab("host", null, "openclaw", "t1", "https://example.test/travel", "Travel checklist"), parse(host))
    assertEquals(ChatBrowserTab("node", "workstation", "work", "t2", null, null), parse(node))
    for (invalid in listOf(
      """{"target":"host","targetId":"t1"}""",
      """{"target":"node","profile":"work","targetId":"t1"}""",
      """{"target":"host","node":"workstation","profile":"work","targetId":"t1"}""",
      """{"target":"host","profile":"work","targetId":" "}""",
      """{"target":"sandbox","profile":"work","targetId":"t1"}""",
    )) {
      assertNull(parse(invalid))
    }
    assertNull(parse(host, name = "web_fetch"))
    assertNull(parse(host, type = "toolCall"))
    assertNull(parse(host, error = true))
    val dispatched =
      checkNotNull(
        parseChatMessageContent(
          Json.parseToJsonElement("""{"type":"toolResult","name":"tool_call","toolCallId":"browser-1","arguments":{"id":"browser","args":{}},"details":{"browserTab":$host},"content":"raw result","isError":false}"""),
        )?.toolActivity,
      )
    assertEquals("browser", dispatched.name)
    assertEquals("raw result", dispatched.result)
    assertEquals(false, dispatched.isError)
    assertNull(dispatched.browserTab)
  }

  @Test
  fun preservesUnnamedResultsForMatchingWithoutInventingCallIdentity() {
    val parsed =
      parseChatMessageContent(
        Json.parseToJsonElement("""{"type":"tool_result","tool_use_id":"call-1","content":"failure details","isError":true}"""),
      )
    assertEquals(ChatToolActivity("call-1", "tool", null, "failure details", true), parsed?.toolActivity)
    assertNull(parseChatMessageContent(Json.parseToJsonElement("""{"type":"toolResult","content":""}""")))
  }

  @Test
  fun boundsToolResultTextAndOnlyProjectsMeaningfulArguments() {
    val longResult = "x".repeat(2_100)
    val result =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolResult","toolCallId":"call-1","name":"exec","content":"$longResult","details":{"secret":"hidden"}}""",
        ),
      )
    val call =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolCall","id":"call-1","name":"exec","arguments":{"command":"./gradlew test","token":"hidden"}}""",
        ),
      )

    assertEquals(2_001, result?.toolActivity?.result?.length)
    assertEquals("command: ./gradlew test", call?.toolActivity?.detail)
    assertEquals(null, call?.toolActivity?.result)
  }

  @Test
  fun toolResultsKeepAllMeaningfulTextBlocksInOrderWithinTheDisplayLimit() {
    val parsed =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolResult","toolCallId":"call-1","content":[{"text":" "},{"text":"first"},{"type":"image","data":"hidden"},{"text":"second"}]}""",
        ),
      )
    assertEquals("first\nsecond", parsed?.toolActivity?.result)
    val bounded =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolResult","toolCallId":"call-1","content":[{"text":"${"x".repeat(1_999)}"},{"text":"second"}]}""",
        ),
      )
    assertEquals("x".repeat(1_999) + "…", bounded?.toolActivity?.result)
  }

  @Test
  fun progressPresentationRejectsUnknownAndUnboundedPlanStatuses() {
    val parsed =
      parseChatMessageContent(
        Json.parseToJsonElement(
          """{"type":"toolCall","id":"progress-1","name":"progress_card","arguments":{"plan":[{"step":"Ready","status":"pending"},{"step":"Working","status":"in_progress"},{"step":"Done","status":"completed"},{"step":"Invalid","status":"${"x".repeat(10_000)}"}]}}""",
        ),
      )
    assertEquals(
      Json.parseToJsonElement("""[{"step":"Ready","status":"pending"},{"step":"Working","status":"in_progress"},{"step":"Done","status":"completed"}]"""),
      parsed?.toolActivity?.arguments?.get("plan"),
    )
  }

  @Test
  fun parsesCodexTextBlocksAsVisibleText() {
    val content =
      Json.parseToJsonElement(
        """{"type":"output_text","text":"Done."}""",
      )

    assertEquals(ChatMessageContent(type = "text", text = "Done."), parseChatMessageContent(content))
  }

  @Test
  fun parsesCapabilityGatedCanvasWidgets() {
    val content =
      Json.parseToJsonElement(
        """{"type":"canvas","preview":{"kind":"canvas","surface":"assistant_message","render":"url","title":"Status","preferredHeight":240,"url":"/__openclaw__/canvas/documents/widget-1/index.html","sandbox":"scripts"}}""",
      )

    assertEquals(
      ChatMessageContent(
        type = "canvas",
        widget =
          ChatWidgetPreview(
            title = "Status",
            path = "/__openclaw__/canvas/documents/widget-1/index.html",
            preferredHeight = 240,
            sandbox = "scripts",
          ),
      ),
      parseChatMessageContent(content),
    )
  }

  @Test
  fun dropsCanvasBlocksWithoutWidgetSandbox() {
    val content =
      Json.parseToJsonElement(
        """{"type":"canvas","preview":{"kind":"canvas","surface":"assistant_message","render":"url","url":"/__openclaw__/canvas/documents/widget-1/index.html"}}""",
      )

    assertNull(parseChatMessageContent(content))
  }

  @Test
  fun dropsCanvasBlocksWithUntrustedWidgetTargets() {
    val content =
      Json.parseToJsonElement(
        """{"type":"canvas","preview":{"kind":"canvas","surface":"assistant_message","render":"url","url":"https://attacker.example/widget.html","sandbox":"scripts"}}""",
      )

    assertNull(parseChatMessageContent(content))
  }

  @Test
  fun resolvesOnlyCapabilityScopedWidgetDocuments() {
    val surface = "https://gateway.example/__openclaw__/cap/token"

    assertEquals(
      "https://gateway.example/__openclaw__/cap/token/__openclaw__/canvas/documents/widget-1/index.html",
      ChatWidgetUrlResolver.resolve(surface, "/__openclaw__/canvas/documents/widget-1/index.html"),
    )
    assertEquals(
      "https://gateway.example/__openclaw__/cap/token/__openclaw__/canvas/documents/widget-1/index.html",
      ChatWidgetUrlResolver.resolve(
        "HTTPS://gateway.example/__openclaw__/cap/token",
        "/__openclaw__/canvas/documents/widget-1/index.html",
      ),
    )
    assertNull(ChatWidgetUrlResolver.resolve("https://gateway.example", "/__openclaw__/canvas/documents/widget-1/index.html"))
    assertNull(ChatWidgetUrlResolver.resolve(surface, "https://attacker.example/widget.html"))
    assertNull(ChatWidgetUrlResolver.resolve(surface, "/__openclaw__/a2ui/index.html"))
    assertNull(ChatWidgetUrlResolver.resolve(surface, "/__openclaw__/canvas/documents/%252e%252e/index.html"))
  }

  @Test
  fun initialResolutionUsesOperatorFallbackWhenNodeUnavailable() {
    val target = "/__openclaw__/canvas/documents/widget-1/index.html"
    val fallbackSurface = "https://operator.example/__openclaw__/cap/fallback"
    val surfaces =
      ChatWidgetSurfaceUrls(
        node = null,
        operator = GatewayCanvasHostRoute(url = fallbackSurface, tls = null),
      )

    val resolved = ChatWidgetUrlResolver.resolvePreferred(surfaces, target, excluding = null)

    assertEquals(ChatWidgetUrlResolver.resolve(fallbackSurface, target), resolved?.url)
  }

  @Test
  fun usesReplacementRouteAfterCapabilityRefreshLosesItsLease() =
    runTest {
      val target = "/__openclaw__/canvas/documents/widget-1/index.html"
      val oldSurface = "https://gateway.example/__openclaw__/cap/old"
      val newSurface = "https://gateway.example/__openclaw__/cap/new"
      val oldPin = "aa".repeat(32)
      val newPin = "bb".repeat(32)
      val failedUrl = ChatWidgetUrlResolver.resolve(oldSurface, target)
      val failedResource = ChatWidgetResource(url = requireNotNull(failedUrl), tls = GatewayTlsParams(oldPin), surfaceRole = ChatWidgetSurfaceRole.NODE)
      var current =
        ChatWidgetSurfaceUrls(
          node = GatewayCanvasHostRoute(url = oldSurface, tls = GatewayTlsParams(oldPin)),
          operator = null,
        )

      val resolved =
        ChatWidgetUrlResolver.resolveAfterFailure(
          target = target,
          failedResource = failedResource,
          currentSurfaceUrls = { current },
          refreshNodeSurface = {
            current =
              ChatWidgetSurfaceUrls(
                node = GatewayCanvasHostRoute(url = newSurface, tls = GatewayTlsParams(newPin)),
                operator = null,
              )
            null
          },
          refreshOperatorSurface = { null },
        )

      assertEquals(ChatWidgetUrlResolver.resolve(newSurface, target), resolved?.url)
      assertEquals(GatewayTlsParams(newPin), resolved?.tls)
    }

  @Test
  fun acceptsSameUrlReplacementWhenTlsPinChanged() =
    runTest {
      val target = "/__openclaw__/canvas/documents/widget-1/index.html"
      val surface = "https://gateway.example/__openclaw__/cap/token"
      val oldPin = "aa".repeat(32)
      val newPin = "bb".repeat(32)
      val url = requireNotNull(ChatWidgetUrlResolver.resolve(surface, target))
      val failedResource = ChatWidgetResource(url = url, tls = GatewayTlsParams(oldPin), surfaceRole = ChatWidgetSurfaceRole.NODE)
      var current =
        ChatWidgetSurfaceUrls(
          node = GatewayCanvasHostRoute(url = surface, tls = GatewayTlsParams(oldPin)),
          operator = null,
        )

      val resolved =
        ChatWidgetUrlResolver.resolveAfterFailure(
          target = target,
          failedResource = failedResource,
          currentSurfaceUrls = { current },
          refreshNodeSurface = {
            current =
              ChatWidgetSurfaceUrls(
                node = GatewayCanvasHostRoute(url = surface, tls = GatewayTlsParams(newPin)),
                operator = null,
              )
            null
          },
          refreshOperatorSurface = { null },
        )

      assertEquals(url, resolved?.url)
      assertEquals(GatewayTlsParams(newPin), resolved?.tls)
    }

  @Test
  fun refreshesNodeOnceBeforeTryingOperatorFallback() =
    runTest {
      val target = "/__openclaw__/canvas/documents/widget-1/index.html"
      val oldSurface = "https://gateway.example/__openclaw__/cap/old"
      val newSurface = "https://gateway.example/__openclaw__/cap/new"
      val fallbackSurface = "https://operator.example/__openclaw__/cap/fallback"
      var refreshCount = 0
      var current =
        ChatWidgetSurfaceUrls(
          node = GatewayCanvasHostRoute(url = oldSurface, tls = null),
          operator = GatewayCanvasHostRoute(url = fallbackSurface, tls = null),
        )
      val initialNode = ChatWidgetUrlResolver.resolvePreferred(current, target, excluding = null)

      val refreshedNode =
        ChatWidgetUrlResolver.resolveAfterFailure(
          target = target,
          failedResource = requireNotNull(initialNode),
          currentSurfaceUrls = { current },
          refreshNodeSurface = {
            refreshCount += 1
            current = current.copy(node = GatewayCanvasHostRoute(url = newSurface, tls = null))
            null
          },
          refreshOperatorSurface = { null },
        )

      assertEquals(ChatWidgetUrlResolver.resolve(newSurface, target), refreshedNode?.url)

      val fallback =
        ChatWidgetUrlResolver.resolveAfterFailure(
          target = target,
          failedResource = requireNotNull(refreshedNode),
          currentSurfaceUrls = { current },
          refreshNodeSurface = {
            refreshCount += 1
            null
          },
          refreshOperatorSurface = { null },
        )

      assertEquals(ChatWidgetUrlResolver.resolve(fallbackSurface, target), fallback?.url)
      assertEquals(1, refreshCount)
    }

  @Test
  fun refreshesOperatorCapabilityWhenNodeUnavailable() =
    runTest {
      val target = "/__openclaw__/canvas/documents/widget-1/index.html"
      val oldSurface = "https://operator.example/__openclaw__/cap/old"
      val newSurface = "https://operator.example/__openclaw__/cap/new"
      val failedResource =
        ChatWidgetResource(
          url = requireNotNull(ChatWidgetUrlResolver.resolve(oldSurface, target)),
          tls = null,
          surfaceRole = ChatWidgetSurfaceRole.OPERATOR,
        )
      var operatorRefreshCount = 0
      var current =
        ChatWidgetSurfaceUrls(
          node = null,
          operator = GatewayCanvasHostRoute(url = oldSurface, tls = null),
        )

      val resolved =
        ChatWidgetUrlResolver.resolveAfterFailure(
          target = target,
          failedResource = failedResource,
          currentSurfaceUrls = { current },
          refreshNodeSurface = { null },
          refreshOperatorSurface = {
            operatorRefreshCount += 1
            GatewayCanvasHostRoute(url = newSurface, tls = null).also {
              current = current.copy(operator = it)
            }
          },
        )

      assertEquals(ChatWidgetUrlResolver.resolve(newSurface, target), resolved?.url)
      assertEquals(1, operatorRefreshCount)
    }

  @Test
  fun parsesInlineAndManagedImageBlocks() {
    val image =
      Json.parseToJsonElement(
        """{"type":"image","mimeType":"image/png","fileName":"chart.png","content":"abc123"}""",
      )
    val managedImage =
      Json.parseToJsonElement(
        """{"type":"image","artifactId":"artifact_managed_image_11111111-1111-4111-8111-111111111111","mimeType":"image/png","fileName":"chart.png","url":"/api/chat/media/outgoing/main/id","openUrl":"/api/chat/media/outgoing/main/id","alt":"Chart","width":1200,"height":800,"sizeBytes":2048}""",
      )

    assertEquals(
      ChatMessageContent(type = "image", mimeType = "image/png", fileName = "chart.png", base64 = "abc123"),
      parseChatMessageContent(image),
    )
    assertEquals(
      ChatMessageContent(
        type = "image",
        mimeType = "image/png",
        fileName = "chart.png",
        artifactId = "artifact_managed_image_11111111-1111-4111-8111-111111111111",
        url = "/api/chat/media/outgoing/main/id",
        openUrl = "/api/chat/media/outgoing/main/id",
        alt = "Chart",
        width = 1200,
        height = 800,
        sizeBytes = 2048,
      ),
      parseChatMessageContent(managedImage),
    )
  }

  @Test
  fun derivesArtifactIdentityForShippedManagedImageBlocks() {
    val image =
      Json.parseToJsonElement(
        """{"type":"image","mimeType":"image/png","url":"/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full"}""",
      )

    assertEquals(
      "artifact_managed_image_11111111-1111-4111-8111-111111111111",
      parseChatMessageContent(image)?.artifactId,
    )
  }

  @Test
  fun derivesArtifactIdentityForManagedAudioAndVideoBlocks() {
    val attachmentId = "22222222-2222-4222-8222-222222222222"
    val url = "/api/chat/media/outgoing/main/$attachmentId/full"

    assertEquals("artifact_managed_media_$attachmentId", managedMediaArtifactId(url))
    assertEquals(
      "artifact_managed_media_$attachmentId",
      parseChatMessageContent(Json.parseToJsonElement("""{"type":"video","mimeType":"video/mp4","url":"$url"}"""))?.artifactId,
    )
  }

  @Test
  fun parsesSupportedPlaybackRenditions() {
    val direct =
      Json.parseToJsonElement(
        """{"type":"video","mimeType":"video/mp4","playback":"transcode"}""",
      )
    val attachment =
      Json.parseToJsonElement(
        """{"type":"attachment","attachment":{"kind":"audio","mimeType":"audio/mp4","playback":"native"}}""",
      )
    val unsupported =
      Json.parseToJsonElement(
        """{"type":"video","mimeType":"video/mp4","playback":"future"}""",
      )

    assertEquals("transcode", parseChatMessageContent(direct)?.playback)
    assertEquals("native", parseChatMessageContent(attachment)?.playback)
    assertEquals(null, parseChatMessageContent(unsupported)?.playback)
  }

  @Test
  fun dropsOversizedInlineImageContentBeforeRendering() {
    val oversized = "A".repeat(CHAT_IMAGE_MAX_BASE64_CHARS + 1)
    val image =
      Json.parseToJsonElement(
        """{"type":"image","mimeType":"image/png","fileName":"large.png","content":"$oversized"}""",
      )

    assertEquals(
      ChatMessageContent(type = "image", mimeType = "image/png", fileName = "large.png", base64 = null),
      parseChatMessageContent(image),
    )
  }

  @Test
  fun dropsInlineAudioAndVideoContentThatRequiresManagedArtifacts() {
    val audio = Json.parseToJsonElement("""{"type":"audio","mimeType":"audio/mpeg","content":"audio-bytes"}""")
    val video = Json.parseToJsonElement("""{"type":"video","mimeType":"video/mp4","content":"video-bytes"}""")

    assertEquals(ChatMessageContent(type = "audio", mimeType = "audio/mpeg"), parseChatMessageContent(audio))
    assertEquals(ChatMessageContent(type = "video", mimeType = "video/mp4"), parseChatMessageContent(video))
  }

  @Test
  fun preservesFlatGatewayDocumentAttachment() {
    val attachment =
      Json.parseToJsonElement(
        """{"type":"attachment","name":"report.txt","url":"https://example.test/report.txt"}""",
      )

    assertEquals(
      ChatMessageContent(type = "file", fileName = "report.txt", url = "https://example.test/report.txt"),
      parseChatMessageContent(attachment),
    )
  }

  @Test
  fun preservesNestedGatewayDocumentAttachment() {
    val attachment =
      Json.parseToJsonElement(
        """{"type":"attachment","attachment":{"kind":"document","label":"pasted-note.txt","mimeType":"text/plain","sizeBytes":48,"url":"/__openclaw__/pasted-note.txt"}}""",
      )

    assertEquals(
      ChatMessageContent(
        type = "file",
        mimeType = "text/plain",
        fileName = "pasted-note.txt",
        url = "/__openclaw__/pasted-note.txt",
        sizeBytes = 48,
      ),
      parseChatMessageContent(attachment),
    )
  }

  @Test
  fun preservesHistoricalFileAttachment() {
    val attachment =
      Json.parseToJsonElement(
        """{"type":"file","fileName":"summary.pdf","mimeType":"application/pdf","url":"/files/summary.pdf"}""",
      )

    assertEquals(
      ChatMessageContent(
        type = "file",
        mimeType = "application/pdf",
        fileName = "summary.pdf",
        url = "/files/summary.pdf",
      ),
      parseChatMessageContent(attachment),
    )
  }

  @Test
  fun dropsUnknownAttachmentKinds() {
    val attachment =
      Json.parseToJsonElement(
        """{"type":"attachment","attachment":{"kind":"future","label":"unknown.bin"}}""",
      )

    assertNull(parseChatMessageContent(attachment))
  }

  @Test
  fun parsesDirectAndAttachmentAudioVideoBlocks() {
    val direct =
      Json.parseToJsonElement(
        """{"type":"audio","mimeType":"audio/mp4","fileName":"voice.m4a"}""",
      )
    val attachment =
      Json.parseToJsonElement(
        """{"type":"attachment","attachment":{"kind":"audio","mimeType":"audio/mpeg","label":"reply.mp3","artifactId":"artifact_managed_media_33333333-3333-4333-8333-333333333333","url":"/api/chat/media/outgoing/main/33333333-3333-4333-8333-333333333333/full","sizeBytes":4096,"durationMs":2100}}""",
      )
    val video =
      Json.parseToJsonElement(
        """{"type":"attachment","attachment":{"kind":"video","mimeType":"video/mp4","fileName":"demo.mp4","artifactId":"artifact_managed_media_44444444-4444-4444-8444-444444444444","url":"/api/chat/media/outgoing/main/44444444-4444-4444-8444-444444444444/full","sizeBytes":8192,"durationMs":5300,"width":1920,"height":1080}}""",
      )

    assertEquals(
      ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "voice.m4a"),
      parseChatMessageContent(direct),
    )
    assertEquals(
      ChatMessageContent(
        type = "audio",
        mimeType = "audio/mpeg",
        fileName = "reply.mp3",
        artifactId = "artifact_managed_media_33333333-3333-4333-8333-333333333333",
        url = "/api/chat/media/outgoing/main/33333333-3333-4333-8333-333333333333/full",
        sizeBytes = 4096,
        durationMs = 2100,
      ),
      parseChatMessageContent(attachment),
    )
    assertEquals(
      ChatMessageContent(
        type = "video",
        mimeType = "video/mp4",
        fileName = "demo.mp4",
        artifactId = "artifact_managed_media_44444444-4444-4444-8444-444444444444",
        url = "/api/chat/media/outgoing/main/44444444-4444-4444-8444-444444444444/full",
        width = 1920,
        height = 1080,
        sizeBytes = 8192,
        durationMs = 5300,
      ),
      parseChatMessageContent(video),
    )
  }

  @Test
  fun parsesTranscriptAudioMediaFieldsAlongsideCaption() {
    val message =
      Json
        .parseToJsonElement(
          """{"content":[{"type":"text","text":"See attached."}],"MediaPaths":["media/inbound/voice.m4a"],"MediaTypes":["audio/x-m4a"]}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "See attached."),
        ChatMessageContent(type = "audio", mimeType = "audio/x-m4a", fileName = "voice.m4a"),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun inboundPhotoRequiresCanonicalReferenceAndBecomesLoadable() {
    val source = "media://inbound/photo---af3c4068.jpg"
    val pathSource = "media://inbound/path-photo.jpg"
    val message =
      Json
        .parseToJsonElement(
          """{"content":"See attached.","__openclaw":{"media":[
        {"url":"$source","kind":"image","contentType":"image/jpeg","fileName":"photo.jpg"},
        {"path":"$pathSource","kind":"image","contentType":"image/png","fileName":"path-photo.jpg"},
        {"url":"media://inbound/..","kind":"image","contentType":"image/png"},
        {"url":"media://inbound/%2e%2e","kind":"image","contentType":"image/png"},
        {"url":"https://example.com/photo.png","kind":"image","contentType":"image/png"},
        {"url":"media://inbound/diagram.svg","kind":"image","contentType":"image/svg+xml; charset=utf-8"}
      ]}}""",
        ).jsonObject
    val parsed = parseChatMessageContents(message)
    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "See attached."),
        ChatMessageContent(type = "image", mimeType = "image/jpeg", fileName = "photo.jpg", url = source),
        ChatMessageContent(type = "image", mimeType = "image/png", fileName = "path-photo.jpg", url = pathSource),
        ChatMessageContent(type = "file", mimeType = "image/svg+xml; charset=utf-8", url = "media://inbound/diagram.svg"),
      ),
      parsed,
    )
    assertEquals(listOf(source, pathSource, "media://inbound/diagram.svg"), parsed.drop(1).map { it.imageLoadKey() })
  }

  @Test
  fun sentDocumentsAndVideosSurviveHistoryOnceEach() {
    val managedId = "11111111-1111-4111-8111-111111111111"
    val managedUrl = "/api/chat/media/outgoing/agent%3Amain%3Amain/$managedId/full"
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":[
            {"type":"text","text":"See attached."},
            {"type":"file","fileName":"listed.pdf","url":"media://inbound/listed.pdf"}
          ],"__openclaw":{"media":[
            {"url":"media://inbound/plan.pdf","kind":"document","contentType":"application/pdf","fileName":"plan.pdf","sizeBytes":812},
            {"path":"media://inbound/budget.csv","contentType":"text/csv","fileName":"budget.csv"},
            {"url":"media://inbound/unknown.bin","kind":"unknown","fileName":"unknown.bin"},
            {"url":"media://inbound/clip.mp4","kind":"video","contentType":"video/mp4","fileName":"clip.mp4"},
            {"url":"$managedUrl","kind":"document","contentType":"application/pdf","fileName":"managed.pdf"},
            {"url":"media://inbound/listed.pdf","kind":"document","contentType":"application/pdf","fileName":"listed.pdf"},
            {"url":"/home/me/private.pdf","kind":"document","contentType":"application/pdf","fileName":"private.pdf"}
          ]}}""",
        ).jsonObject

    val parsed = parseChatMessageContents(message)

    assertEquals(
      listOf(
        "file" to "media://inbound/listed.pdf",
        "file" to "media://inbound/plan.pdf",
        "file" to "media://inbound/budget.csv",
        "file" to "media://inbound/unknown.bin",
        "video" to "media://inbound/clip.mp4",
        "file" to "artifact_managed_media_$managedId",
      ),
      parsed.drop(1).map { it.type to it.imageLoadKey() },
    )
    assertEquals(
      ChatMessageContent(type = "file", mimeType = "application/pdf", fileName = "plan.pdf", url = "media://inbound/plan.pdf", sizeBytes = 812),
      parsed[2],
    )
  }

  @Test
  fun legacyAndCanonicalVoiceFactsDoNotDuplicateTheVoiceRow() {
    // The legacy row won the overlap and dropped the canonical duration and size.
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":"hi","MediaPaths":["/tmp/voice.m4a"],"MediaTypes":["audio/mp4"],"__openclaw":{"media":[
            {"url":"media://inbound/voice.m4a","contentType":"audio/mp4","kind":"audio","fileName":"voice.m4a","durationMs":76000,"sizeBytes":4096,"transcribed":true}
          ]}}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "hi"),
        ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "voice.m4a", sizeBytes = 4096, durationMs = 76_000, transcribed = true),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun structuredVoiceContentRetainsCanonicalTranscriptionAndMetadata() {
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":[
            {"type":"text","text":"📝 \"actual spoken words\""},
            {"type":"audio","mimeType":"audio/mp4","fileName":"voice.m4a","url":"media://inbound/voice.m4a"}
          ],"__openclaw":{"media":[
            {"kind":"audio","contentType":"audio/mp4","fileName":"voice.m4a","durationMs":76000,"sizeBytes":4096,"transcribed":true}
          ]}}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "📝 \"actual spoken words\""),
        ChatMessageContent(
          type = "audio",
          mimeType = "audio/mp4",
          fileName = "voice.m4a",
          url = "media://inbound/voice.m4a",
          sizeBytes = 4096,
          durationMs = 76_000,
          transcribed = true,
        ),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun legacyOnlyVoiceRowKeepsTranscribedIndexes() {
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":"hi","MediaPaths":["/tmp/photo.jpg","/tmp/voice.m4a"],"MediaTypes":["image/jpeg","audio/mp4"],"MediaTranscribedIndexes":[1]}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "hi"),
        ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "voice.m4a", transcribed = true),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun canonicalAudioKindWithoutAMimeTypeKeepsTheVoiceRow() {
    // A bare `kind: "audio"` fact was discarded because contentType was absent.
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":"hi","__openclaw":{"media":[
            {"kind":"audio","fileName":"voice.m4a","durationMs":76000},
            {"kind":"audio","contentType":"image/jpeg","fileName":"not-audio.jpg"}
          ]}}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "hi"),
        ChatMessageContent(type = "audio", fileName = "voice.m4a", durationMs = 76_000),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun everyMediaFactRendersOneRowForEachKindAndMimeType() {
    val mimeTypes = listOf(null, "image/png", "image/svg+xml", "audio/mp4", "video/mp4", "application/octet-stream")
    val files = List(mimeTypes.size) { "file" }
    val rows =
      mapOf(
        null to listOf("file", "image", "file", "audio", "video", "file"),
        "image" to listOf("image", "image", "file", "file", "file", "image"),
        "audio" to listOf("audio", "file", "file", "audio", "file", "file"),
        "video" to listOf("video", "file", "file", "file", "video", "video"),
        "document" to files,
        "sticker" to files,
        "unknown" to files,
      )
    for (key in listOf("contentType", "mimeType")) {
      for ((kind, expected) in rows) {
        val rendered =
          mimeTypes.map { mimeType ->
            val fact =
              buildJsonObject {
                put("url", "media://inbound/sent.bin")
                kind?.let { put("kind", it) }
                mimeType?.let { put(key, it) }
              }
            val message =
              buildJsonObject {
                put("role", "user")
                put("__openclaw", buildJsonObject { put("media", JsonArray(listOf(fact))) })
              }
            val part = parseChatMessageContents(message).single()
            when {
              part.isDetachedChatAttachment() -> part.type
              part.isAudioAttachment() -> "audio"
              part.isVideoAttachment() -> "video"
              else -> "none"
            }
          }
        assertEquals("$kind under $key", expected, rendered)
      }
    }
  }

  @Test
  fun bareCanonicalAudioFactIsNotDedupedAgainstTheTextPart() {
    // The text part's null MIME/filename matched the bare audio fact and dropped it.
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":"hi","__openclaw":{"media":[{"kind":"audio","durationMs":76000}]}}""",
        ).jsonObject

    assertEquals(
      listOf(
        ChatMessageContent(type = "text", text = "hi"),
        ChatMessageContent(type = "audio", durationMs = 76_000),
      ),
      parseChatMessageContents(message),
    )
  }

  @Test
  fun historyRefreshKeepsThePhotoAndVoiceNoteAfterTranscription() {
    val message =
      Json
        .parseToJsonElement(
          """{"role":"user","content":"See attached.\n📝 \"A synthetic voice note.\"","__openclaw":{"media":[
          {"url":"media://inbound/photo.jpg","contentType":"image/jpeg","kind":"image","fileName":"photo.jpg"},
          {"url":"media://inbound/voice.m4a","contentType":"audio/mp4","kind":"audio","fileName":"voice.m4a","durationMs":5000,"transcribed":true}
        ]}}""",
        ).jsonObject

    val content = parseChatMessageContents(message)

    assertEquals(listOf("text", "image", "audio"), content.map { it.type })
    assertEquals("media://inbound/photo.jpg", content[1].url)
    assertEquals("voice.m4a", content[2].fileName)
    assertEquals(5_000L, content[2].durationMs)
  }
}
