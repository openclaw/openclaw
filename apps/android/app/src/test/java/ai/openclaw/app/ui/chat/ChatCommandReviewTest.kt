package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayApprovalScope
import ai.openclaw.app.GatewayApprovalTerminalStatus
import ai.openclaw.app.GatewayExecApprovalInboxState
import ai.openclaw.app.GatewayExecApprovalRecord
import ai.openclaw.app.GatewayExecApprovalSnapshot
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.LOGIN_REVIEW_WARNING
import ai.openclaw.app.chat.ChatCommandReviewStatus
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.chatControllerTestJson
import ai.openclaw.app.chat.parseChatCommandReview
import ai.openclaw.app.chat.withReview
import ai.openclaw.app.gatewayExecApprovalRemoteTerminalNotice
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.findCommandApproval
import ai.openclaw.app.withApprovals
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-mdpi")
class ChatCommandReviewTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val now = System.currentTimeMillis()

  private fun request(id: String = "build") = GatewayExecApprovalSummary(id = id, commandText = verbatimText("npm run $id"), allowedDecisions = listOf("allow-once", "deny"), createdAtMs = now, expiresAtMs = now + 120_000)

  @Test
  fun reviewOpenWhenAnotherClientDecidesStaysReadableWithoutDecisions() {
    var inbox by mutableStateOf(GatewayExecApprovalInboxState(approvals = listOf(request(), request("links"))))
    val decided = mutableListOf<String>()
    composeRule.setContent {
      ClawDesignTheme {
        ChatCommandReviewSheet(checkNotNull(findCommandApproval("build", inbox.approvals, inbox.records)), "Molty", "Studio", "Launch notes", decided::add, {})
      }
    }
    composeRule.onNodeWithText("Allow once").assertIsDisplayed()
    composeRule.onNodeWithText("Approval for future runs").assertDoesNotExist()

    val terminal = GatewayExecApprovalSnapshot.Terminal("build", GatewayApprovalTerminalStatus.Denied, "deny", resolvedAtMs = now)
    composeRule.runOnIdle { inbox = inbox.withApprovals(listOf(request("links")), gatewayExecApprovalRemoteTerminalNotice(terminal)) }
    composeRule.onNodeWithText("npm run build").assertIsDisplayed()
    composeRule.onNodeWithText("This command was denied elsewhere.").assertIsDisplayed()
    composeRule.onNodeWithText("Allow once").assertDoesNotExist()
    composeRule.onNodeWithText("Deny").assertDoesNotExist()
    assertTrue(decided.isEmpty())
  }

  @Test
  fun cardShowsScopeWarningAndErrorBeforeTheDecision() {
    val approval = request().copy(scope = GatewayApprovalScope(verbatimText("Posts externally to server")), warningText = "Deletes remote files.", errorText = "Try again.")
    composeRule.setContent { ClawDesignTheme { ChatApprovalCard(approval, "Molty", "Studio", {}, {}) } }
    listOf("npm run build", "Posts externally to server", "Deletes remote files.", "Try again.", "Allow once").forEach { composeRule.onNodeWithText(it).assertIsDisplayed() }
  }

  @Test
  fun loginCardWithoutTheDirectoryKeepsDenialAndExplainsRecovery() {
    val approval = request().copy(host = "gateway", warningText = LOGIN_REVIEW_WARNING)
    val decided = mutableListOf<String>()
    composeRule.setContent { ClawDesignTheme { ChatApprovalCard(approval, "Molty", "Studio", {}, decided::add) } }
    composeRule.onNodeWithText("Allow once").assertDoesNotExist()
    composeRule.onNodeWithText("Destination unavailable. Review this request in the Control UI.").assertIsDisplayed()
    composeRule.onNodeWithText("Deny").performClick()
    assertEquals(listOf("deny"), decided)
  }

  @Test
  fun loginReviewShowsTheExactTargetAndOnlyOffersRepeatUseInTheSheet() {
    val request =
      request().copy(
        host = "node",
        nodeId = "studio-node-east",
        agentId = "reports-agent",
        cwd = "/work/reports ",
        warningText = LOGIN_REVIEW_WARNING,
        allowedDecisions = listOf("deny", "allow-once", "allow-always"),
      )
    var expanded by mutableStateOf(false)
    composeRule.setContent {
      ClawDesignTheme {
        if (expanded) {
          ChatCommandReviewSheet(checkNotNull(findCommandApproval(request.id, listOf(request), emptyList())), "Molty", "Studio", "Reports", {}, {})
        } else {
          ChatApprovalCard(request, "Molty", "Studio", { expanded = true }, {})
        }
      }
    }
    composeRule.onNodeWithText("studio-node-east", substring = true).assertIsDisplayed()
    composeRule.onNodeWithText("reports-agent", substring = true).assertIsDisplayed()
    composeRule.onNodeWithText("\"/work/reports \"", substring = true).assertIsDisplayed()
    composeRule.onNodeWithText(LOGIN_REVIEW_WARNING.substringBefore("\n\n")).assertIsDisplayed()
    composeRule.onNodeWithText("Always allow", substring = true).assertDoesNotExist()
    composeRule.onNodeWithText("npm run build").performClick()
    composeRule.onNodeWithText(LOGIN_REVIEW_WARNING).assertExists()
    composeRule.onNodeWithText("\"/work/reports \"", substring = true).assertExists()
    composeRule.onNodeWithText("Approval for future runs").assertExists()
  }

  @Test
  fun expiredRequestLeavesOneRecordAndNeverBecomesPendingAgain() {
    val expired = GatewayExecApprovalInboxState(approvals = listOf(request())).withApprovals(emptyList(), nowMs = now + 120_000)
    assertEquals(GatewayApprovalTerminalStatus.Expired, expired.records.single().status)
    assertTrue(checkNotNull(findCommandApproval("build", expired.approvals, expired.records)).decisions.isEmpty())
    assertEquals(expired.records, expired.withApprovals(emptyList(), nowMs = now + 240_000).records)
  }

  @Test
  fun decisionsStayInTheirTurnAndAutomaticReviewsFollowTheirOwnCommand() {
    val review = checkNotNull(parseChatCommandReview(chatControllerTestJson.parseToJsonElement("""{"id":"r","label":"Guardian","status":"denied","rationale":"Outside the workspace."}""")))
    val late = review.copy(status = ChatCommandReviewStatus.Reviewing)
    assertEquals(listOf(review), listOf(review).withReview(late))

    fun tool(
      id: String,
      reviewed: Boolean,
    ) = ChatMessageContent(
      type = "toolResult",
      toolActivity =
        ChatToolActivity(id, "exec", "npm run $id", "done", isError = !reviewed, arguments = chatControllerTestJson.parseToJsonElement("""{"command":"npm run $id"}""") as kotlinx.serialization.json.JsonObject, reviews = if (reviewed) listOf(review) else emptyList()),
    )
    val history =
      listOf(
        ChatMessage(id = "ask", role = "user", content = listOf(ChatMessageContent(text = "Build")), timestampMs = 100),
        ChatMessage(id = "work", role = "assistant", content = listOf(tool("build", reviewed = true), tool("links", reviewed = false)), timestampMs = 200),
        ChatMessage(id = "next", role = "user", content = listOf(ChatMessageContent(text = "Continue")), timestampMs = 400),
      )
    val record = GatewayExecApprovalRecord(request("test").copy(createdAtMs = 300), GatewayApprovalTerminalStatus.Allowed, "allow-once", 350, resolvedHere = true)
    val prepared = prepareChatHistory(history, "main", "main")
    val timeline = prepared.buildTimeline(0, emptyList(), null, approvals = listOf(record))
    val items = timeline.items
    val receipts = items.filterIsInstance<ChatTimelineItem.CommandReceipt>().map { it.receipt }
    assertEquals(listOf("test"), receipts.filterIsInstance<ChatCommandReceipt.Approval>().map { it.record.request.id })
    assertEquals(listOf("npm run build"), receipts.filterIsInstance<ChatCommandReceipt.Automatic>().map { it.command })
    val next = items.indexOfFirst { it is ChatTimelineItem.Message && it.message.id == "next" }
    assertTrue("Both decisions stay above the next request", items.indexOfFirst { it is ChatTimelineItem.CommandReceipt } > next)
    val latest = prepared.buildTimeline(0, emptyList(), null, approvals = listOf(record, record.copy(request = request("deploy").copy(createdAtMs = 500))))
    assertTrue("A decision at the end scrolls into view", latest.latestContentVersion != timeline.latestContentVersion)
  }
}
