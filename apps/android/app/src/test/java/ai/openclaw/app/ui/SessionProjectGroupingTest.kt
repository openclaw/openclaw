package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionAgentStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionProjectIdentity
import ai.openclaw.app.chat.SessionProjectSource
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionProjectGroupingTest {
  @Test
  fun groupingIsOffByDefaultAndTurningItOffRestoresTheExistingSections() {
    val entries = listOf(session("manual", ATLAS, category = "Research"), session("plain", ATLAS), session("pin", ATLAS, pinned = true))
    val before = buildSessionTreeSections(entries, listOf("Research"))

    assertEquals(listOf("Pinned: pin", "#Research: manual", "Ungrouped: plain"), layout(before))
    assertEquals(
      listOf("Pinned: pin", "atlas: manual,plain", "#Research: "),
      layout(buildSessionTreeSections(entries, listOf("Research"), groupByProject = true)),
    )
    assertEquals(before, buildSessionTreeSections(entries, listOf("Research"), groupByProject = false))
  }

  @Test
  fun worktreesJoinTheirRepositoryUsingWebPrecedence() {
    for ((json, expected) in listOf(
      """{"worktree":{"repoRoot":"/src/atlas"},"spawnedCwd":"/elsewhere"}""" to "/src/atlas",
      """{"spawnedWorkspaceDir":"/src/atlas/.claude/worktrees/feature/","spawnedCwd":"/other"}""" to "/src/atlas",
      """{"spawnedCwd":"C:\\src\\atlas\\.claude\\worktrees\\feature"}""" to "C:\\src\\atlas",
      """{"repository":{"url":"https://example.test/team/atlas.git"},"worktree":{"repoRoot":"/src/atlas"}}""" to "https://example.test/team/atlas",
      """{"execNode":"node-1","execCwd":"/remote/atlas","worktree":{"repoRoot":"/src/atlas"},"spawnedCwd":"/local"}""" to "/remote/atlas",
      """{"execNode":"node-1","spawnedWorkspaceDir":"/local"}""" to null,
      """{"spawnedWorkspaceDir":" "}""" to null,
      """{"spawnedWorkspaceDir":"/"}""" to null,
      """{}""" to null,
    )) {
      assertEquals(json, expected, source(json).identity?.path)
    }
    val sections =
      buildSessionTreeSections(
        listOf(
          session("checkout", ATLAS),
          session("worktree", """{"spawnedWorkspaceDir":"/src/atlas/.claude/worktrees/feature"}"""),
          session("managed", """{"worktree":{"id":"w","repoRoot":"/src/atlas"},"spawnedWorkspaceDir":"/state/worktrees/w"}"""),
        ),
        groupByProject = true,
      )
    assertEquals(listOf("atlas: checkout,worktree,managed"), layout(sections))
  }

  @Test
  fun linkedDeviceFolderWinsAndStaysSeparatePerDevice() {
    val linked = """{"deviceFolder":{"deviceId":"device-a","path":"/srv/app"},"repository":{"url":"https://example.test/old"}}"""
    assertEquals(SessionProjectIdentity("/srv/app", "device-a"), source(linked).identity)
    val sections =
      buildSessionTreeSections(
        listOf(session("a", linked), session("b", linked.replace("device-a", "device-b")), session("local", """{"spawnedCwd":"/srv/app"}""")),
        groupByProject = true,
      )
    assertEquals(listOf("/srv/app: local", "/srv/app · device-a: a", "/srv/app · device-b: b"), layout(sections))
  }

  @Test
  fun attentionAndWorkingThreadsStayInTheirProjectAndShowStatusOnTheRow() {
    val nowMs = 1_000L
    val entries =
      listOf(
        session("approval-parent", ATLAS, pinned = true),
        session("approval-child", OTHER, parent = "approval-parent"),
        session("failed", ATLAS).copy(status = "failed", lastRunError = "Boom", endedAt = 10L),
        session("seen-failure", ATLAS).copy(status = "failed", lastRunError = "Boom", endedAt = 10L, lastReadAt = 20L),
        session("declared", ATLAS).copy(agentStatus = ChatSessionAgentStatus("Waiting", nowMs + 1, "question")),
        session("expired", ATLAS).copy(agentStatus = ChatSessionAgentStatus("Waiting", nowMs, "question")),
        session("running-parent", ATLAS),
        session("running-child", parent = "running-parent").copy(hasActiveRun = true),
        session("pin", ATLAS, pinned = true),
        session("parent", ATLAS),
        session("child", OTHER, parent = "parent"),
        session("manual", category = "Research"),
        session("plain"),
      )
    val sections =
      buildSessionTreeSections(
        entries,
        nowMs = nowMs,
        groupByProject = true,
        hasPendingRequest = { it.key == "approval-child" },
      )
    assertEquals(
      listOf(
        "Pinned: approval-parent,>approval-child,pin",
        "atlas: failed,seen-failure,declared,expired,running-parent,>running-child,parent,>child",
        "#Research: manual",
        "Ungrouped: plain",
      ),
      layout(sections),
    )
    assertEquals(
      mapOf(
        "approval-parent" to ATTENTION,
        "approval-child" to ATTENTION,
        "failed" to SessionDescendantState(hasFailure = true),
        "declared" to ATTENTION,
        "running-parent" to RUNNING,
        "running-child" to RUNNING,
      ),
      statuses(sections),
    )
    assertEquals(entries.toSet(), sections.flatMap { it.entries }.map { it.session }.toSet())
  }

  @Test
  fun parentRowIconsAgreeWhetherCollapsedOrExpanded() {
    val failed = session("child", parent = "parent").copy(status = "failed", lastRunError = "Boom", endedAt = 10L)
    val idle = session("child", parent = "parent")
    val cases =
      listOf(
        Triple("read failure", failed.copy(lastReadAt = 20L), NONE),
        Triple("attention", idle, ATTENTION),
        Triple("unread failure", failed, FAILURE),
        Triple("read failure with attention", failed.copy(lastReadAt = 20L), ATTENTION),
        Triple("running", idle.copy(hasActiveRun = true), RUNNING),
        Triple("stored running status", idle.copy(status = "running"), NONE),
      )
    for ((name, child, expected) in cases) {
      for (expanded in listOf(true, false)) {
        for (compact in listOf(true, false)) {
          val parent =
            buildSessionTreeSections(
              listOf(session("parent", ATLAS), child),
              collapsedSessionKeys = if (expanded) emptySet() else setOf("parent"),
              groupByProject = true,
              hasPendingRequest = { it.key == "child" && name.endsWith("attention") },
            ).single().entries.first()
          assertEquals("$name expanded=$expanded compact=$compact", expected, parent.rowSignals(expanded, compact) ?: NONE)
          val subtitleState = expected.takeUnless { expanded } ?: NONE
          assertEquals("$name subtitle expanded=$expanded", subtitleState, parent.collapsedSummary(expanded) ?: NONE)
        }
      }
    }
  }

  @Test
  fun projectViewKeepsCurrentAndUnreadMarkersOnCollapsedParents() {
    val entries = listOf(session("parent", ATLAS), session("child", parent = "parent").copy(unread = true))
    for (compact in listOf(true, false)) {
      val parent =
        buildSessionTreeSections(
          entries,
          collapsedSessionKeys = setOf("parent"),
          currentSessionKey = "child",
          groupByProject = true,
          hasPendingRequest = { it.key == "child" },
        ).single().entries.first()
      assertEquals(
        ATTENTION.copy(containsCurrent = true, hasUnread = true),
        parent.rowSignals(expanded = false, compact = compact),
      )
    }
    val quiet =
      buildSessionTreeSections(entries, collapsedSessionKeys = setOf("parent"), groupByProject = true)
        .single()
        .entries
        .first()
    assertEquals(SessionDescendantState(hasUnread = true), quiet.rowSignals(expanded = false, compact = true))
    assertEquals(null, quiet.rowSignals(expanded = false, compact = false))
  }

  @Test
  fun groupingOffKeepsCollapsedSummaryInCompactRowsOnly() {
    val entries =
      listOf(
        session("parent", ATLAS),
        session("child", parent = "parent").copy(status = "failed", lastRunError = "Boom", endedAt = 10L, lastReadAt = 20L),
      )
    for (expanded in listOf(true, false)) {
      val parent =
        buildSessionTreeSections(entries, collapsedSessionKeys = if (expanded) emptySet() else setOf("parent"))
          .single()
          .entries
          .first()
      assertEquals(FAILURE.takeUnless { expanded }, parent.rowSignals(expanded, compact = true))
      assertEquals(null, parent.rowSignals(expanded, compact = false))
    }
  }

  @Test
  fun filedChildrenStayWithTheirFamilyOnlyInProjectView() {
    val entries =
      listOf(
        session("parent", ATLAS),
        session("filed-child", OTHER, category = "Research", parent = "parent"),
        session("filed-grandchild", category = "Research", parent = "filed-child"),
        session("detached", OTHER, category = "Research", parent = "parent").copy(sidebarRoot = true),
      )
    assertEquals(
      listOf("#Research: filed-child,filed-grandchild,detached", "Ungrouped: parent"),
      layout(buildSessionTreeSections(entries)),
    )
    assertEquals(
      listOf("atlas: parent,>filed-child,>>filed-grandchild", "other: detached"),
      layout(buildSessionTreeSections(entries, groupByProject = true)),
    )
    assertEquals(
      mapOf("parent" to ATTENTION, "filed-child" to ATTENTION, "filed-grandchild" to ATTENTION),
      statuses(buildSessionTreeSections(entries, groupByProject = true, hasPendingRequest = { it.key == "filed-grandchild" })),
    )
  }

  @Test
  fun rowsWithoutProjectDataKeepTheirExistingSections() {
    val entries = listOf(session("manual", category = "Research"), session("plain"), session("pin", pinned = true))
    assertEquals(layout(buildSessionTreeSections(entries)), layout(buildSessionTreeSections(entries, groupByProject = true)))
  }

  @Test
  fun cachedRunStatusNeedsALiveSignalToCountAsWorking() {
    val cached = listOf(session("running").copy(status = "running"), session("queued").copy(status = "queued"))
    val cachedByProject = buildSessionTreeSections(cached, groupByProject = true)
    assertEquals(layout(buildSessionTreeSections(cached)), layout(cachedByProject))
    assertEquals(emptyMap<String, SessionDescendantState>(), statuses(cachedByProject))

    val live =
      listOf(
        session("running", ATLAS).copy(status = "running", hasActiveRun = true),
        session("subagent", ATLAS).copy(hasActiveSubagentRun = true),
        session("stopped", ATLAS).copy(status = "running", hasActiveRun = false),
        session("finished", ATLAS).copy(status = "done", hasActiveRun = true),
      )
    assertEquals(mapOf("running" to RUNNING, "subagent" to RUNNING), statuses(buildSessionTreeSections(live, groupByProject = true)))
  }

  @Test
  fun sameNamedProjectsAreDistinguishable() {
    val paths = listOf("/src/atlas", "/vendor/atlas", "/a/x/dup", "/b/x/dup", "/src/solo")
    assertEquals(
      listOf("src/atlas", "vendor/atlas", "/a/x/dup", "/b/x/dup", "solo"),
      sessionProjectTitles(paths.map { SessionProjectIdentity(it) }).values.toList(),
    )
    val devices = listOf("0123456789-a", "0123456789-b", "abcdefghij").map { SessionProjectIdentity("/srv/app", it) }
    assertEquals(
      listOf("/srv/app · 0123456789-a", "/srv/app · 0123456789-b", "/srv/app · abcdefgh…"),
      sessionProjectTitles(devices).values.toList(),
    )
  }

  private fun layout(sections: List<SessionTreeSection>): List<String> =
    sections.map { section ->
      val rows = section.entries.joinToString(",") { ">".repeat(it.depth) + it.session.key }
      "${if (section.isCategory) "#" else ""}${section.title}: $rows"
    }

  private fun statuses(sections: List<SessionTreeSection>): Map<String, SessionDescendantState> =
    sections
      .flatMap { it.entries }
      .associate { it.session.key to requireNotNull(it.projectViewStatus) }
      .filterValues { it.hasActionableState }

  private fun source(json: String): SessionProjectSource = SessionProjectSource.parse(Json.parseToJsonElement(json).jsonObject)

  private fun session(
    key: String,
    project: String = "{}",
    category: String? = null,
    pinned: Boolean? = null,
    parent: String? = null,
  ): ChatSessionEntry =
    ChatSessionEntry(
      key = key,
      updatedAtMs = null,
      category = category,
      pinned = pinned,
      spawnedBy = parent,
      projectSource = source(project),
    )

  private companion object {
    val NONE = SessionDescendantState()
    val FAILURE = SessionDescendantState(hasFailure = true)
    val ATTENTION = SessionDescendantState(hasAttention = true)
    val RUNNING = SessionDescendantState(hasRunning = true)
    const val ATLAS = """{"spawnedWorkspaceDir":"/src/atlas"}"""
    const val OTHER = """{"spawnedWorkspaceDir":"/src/other"}"""
  }
}
