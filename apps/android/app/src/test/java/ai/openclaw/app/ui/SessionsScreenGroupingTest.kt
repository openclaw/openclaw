package ai.openclaw.app.ui

import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.chat.ChatSessionAgentStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset
import java.util.Locale

class SessionsScreenGroupingTest {
  @Test
  fun sessionActionsNeverChangeAnotherGateway() {
    var gateway = "gateway-a"
    val sent = mutableListOf<ChatSessionPatch>()
    val actions = SessionActions(CoroutineScope(Dispatchers.Unconfined), { gateway }, { sent.add(it) })
    val pressed = session("agent:main:dashboard:work")

    actions.openMenu(pressed)
    gateway = "gateway-b"
    actions.commit(pressed.patch().copy(label = "Renamed"))
    assertEquals(emptyList<ChatSessionPatch>(), sent)

    actions.openMenu(pressed)
    actions.commit(pressed.patch().copy(label = "Renamed"))
    assertEquals(listOf(pressed.key to "Renamed"), sent.map { it.key to it.label })

    sent.clear()
    actions.setArchived(pressed, true)
    val undo = requireNotNull(actions.undo)
    gateway = "gateway-a"
    actions.restoreArchived(undo)
    assertEquals(listOf<Boolean?>(true), sent.map { it.archived })
    assertEquals(null, actions.undo)
  }

  @Test
  fun reservedRecallHelpersStayDiscoverableWithoutCrowdingNavigation() {
    val nowMs = 1_800_000_000_000L
    val ordinaryKeys =
      listOf(
        "agent:main:dashboard:picnic",
        "agent:main:dashboard:active-memory:notes",
        "agent:main:active-memory:0123456789a",
        "agent:main:active-memory:0123456789abc0",
        "agent:main:active-memory:0123456789ag",
        "active-memory:0123456789ab",
        "agent::active-memory:0123456789ab",
        "agent:main:active-memory:0123456789ab:child",
        "agent:main:dashboard:my-active-memory:0123456789ab",
      )
    val helperKeys =
      listOf(
        "agent:main:active-memory:0123456789ab",
        "agent:main:dashboard:picnic:active-memory:0123456789ab",
        " AGENT:OPS:dashboard:picnic:ACTIVE-MEMORY:ABCDEF012345 ",
        "agent:main:subagent:worker:active-memory:0123456789ab",
      )
    val ordinary = ordinaryKeys.map { session(it) }
    val helpers = helperKeys.map { session(it) }
    val entries = ordinary + helpers
    val current = ordinaryKeys.first()

    fun keys(
      filter: SessionFilter,
      selected: String = current,
      rows: List<ChatSessionEntry> = entries,
    ) = resolveSessionBrowserEntries(rows, selected, filter, nowMs = nowMs).map { it.key }

    assertEquals(ordinaryKeys, keys(SessionFilter.Recent))
    assertEquals(ordinaryKeys.sorted(), sidebarRecentSessions(entries, current, nowMs).map { it.key })
    for (helper in helpers) {
      assertEquals(helper.key, ordinaryKeys + helper.key, keys(SessionFilter.Recent, helper.key))
      assertEquals(
        ordinaryKeys,
        keys(SessionFilter.Recent, helper.key, ordinary + helper.copy(snoozedUntil = nowMs + 1_000)),
      )
    }
    val namedHelper = helpers.first().copy(label = "Recall", displayName = "Recall", createdActorType = "human")
    assertEquals(ordinaryKeys, keys(SessionFilter.Recent, rows = ordinary + namedHelper))
    val archivedHelper = helpers.first().copy(archived = true)
    assertEquals(ordinaryKeys, keys(SessionFilter.Recent, rows = ordinary + archivedHelper))
    assertEquals(ordinaryKeys + archivedHelper.key, keys(SessionFilter.Recent, archivedHelper.key, ordinary + archivedHelper))
  }

  @Test
  fun snoozedFilterSeparatesSleepingRowsUntilTheirDeadline() {
    val nowMs = 1_800_000_000_000L
    val entries =
      listOf(
        session("active"),
        session("sleeping").copy(snoozedUntil = nowMs + 1_000),
        session("expired").copy(snoozedUntil = nowMs),
        session("archived").copy(archived = true, snoozedUntil = nowMs + 1_000),
      )

    fun keys(
      filter: SessionFilter,
      current: String = "active",
      time: Long = nowMs,
    ) = resolveSessionBrowserEntries(entries, current, filter, nowMs = time).map { it.key }

    assertEquals(listOf("active", "expired"), keys(SessionFilter.Recent))
    assertEquals(listOf("sleeping"), keys(SessionFilter.Snoozed))
    val sleeping = entries[1]
    val writable = PersonalSessionPinAccess.Verified(ownSessionsOnly = false)
    assertEquals(null, writable.nextSessionPin(sleeping, nowMs + 999))
    assertEquals(true, writable.nextSessionPin(sleeping, nowMs + 1_000))
    assertEquals(null, PersonalSessionPinAccess.ReadOnly.nextSessionPin(sleeping, nowMs + 1_000))
    assertEquals(false, writable.copy(savedKeys = setOf(sleeping.key)).nextSessionPin(sleeping.copy(pinned = false), nowMs))
    assertEquals(listOf("archived"), keys(SessionFilter.Archived))
    assertEquals(listOf("active", "sleeping", "expired"), keys(SessionFilter.Recent, time = nowMs + 1_000))
    assertEquals(emptyList<String>(), keys(SessionFilter.Snoozed, time = nowMs + 1_000))
    assertEquals(listOf("active", "sleeping", "expired", "archived"), keys(SessionFilter.Recent, current = "archived", time = nowMs + 1_000))
  }

  @Test
  fun onlyTopLevelSessionsOfferPinAndEveryPinnedOneOffersUnpin() {
    val writable = PersonalSessionPinAccess.Verified(ownSessionsOnly = false)
    val root = ChatSessionEntry(key = "agent:main:chat", updatedAtMs = 1, sidebarRoot = true)
    val child = root.copy(sidebarRoot = false)
    val pinnable =
      listOf(
        root,
        root.copy(parentSessionKey = "agent:main:other"),
        child,
        child.copy(parentSessionKey = "agent:main:main"),
        root.copy(key = "agent:subagent:chat"),
      )
    val refused =
      listOf(
        child.copy(sidebarParentKey = "agent:main:parent"),
        child.copy(sidebarParentKey = "agent:main:parent", category = "Work"),
        root.copy(sidebarParentHidden = true),
        child.copy(spawnedBy = "agent:main:main"),
        child.copy(parentSessionKey = "agent:main:other"),
        root.copy(key = "agent:main:subagent:one"),
      )
    assertEquals(pinnable.map { true }, pinnable.map { writable.nextSessionPin(it, nowMs = 0) })
    assertEquals(refused.map { null }, refused.map { writable.nextSessionPin(it, nowMs = 0) })
    assertEquals(refused.map { false }, refused.map { writable.nextSessionPin(it.copy(pinned = true), nowMs = 0) })
    assertEquals(refused.map { false }, refused.map { writable.copy(savedKeys = setOf(it.key)).nextSessionPin(it, nowMs = 0) })
  }

  @Test
  fun snoozeMenuRequiresADurableNonArchivedUnprotectedSession() {
    val eligible = session("agent:main:dashboard:work").copy(sessionId = "durable")
    assertEquals(true, canSnoozeSession(eligible))
    assertEquals(true, canSnoozeSession(eligible.copy(pinned = true, hasActiveRun = true)))
    assertEquals(true, canSnoozeSession(eligible.copy(parentSessionKey = "agent:main:main")))
    listOf(
      eligible.copy(key = "agent:main:subagent:child"),
      eligible.copy(key = "subagent:child"),
      eligible.copy(parentSessionKey = "parent"),
      eligible.copy(spawnedBy = "parent"),
    ).forEach { assertEquals(it.toString(), true, canSnoozeSession(it)) }
    val ineligible =
      listOf(
        eligible.copy(sessionId = null),
        eligible.copy(sessionId = " "),
        eligible.copy(archived = true),
        eligible.copy(isMain = true),
        eligible.copy(key = "main"),
        eligible.copy(key = "agent:main:main"),
        eligible.copy(key = "global"),
        eligible.copy(key = "unknown"),
      )
    ineligible.forEach { assertEquals(it.toString(), false, canSnoozeSession(it)) }
  }

  @Test
  fun sessionPresentationTitlePrefersExplicitNamesAndKeepsDashboardPlaceholdersLocal() {
    val dashboardKey = "agent:main:dashboard:fresh"

    assertEquals(
      "Manual name",
      sessionPresentationTitle(
        ChatSessionEntry(
          key = dashboardKey,
          updatedAtMs = null,
          label = "Manual name",
          displayName = "Generated title",
        ),
      ) { "Main thread" },
    )
    assertEquals(
      "OpenClaw App · Release planning",
      sessionPresentationTitle(
        ChatSessionEntry(
          key = dashboardKey,
          updatedAtMs = null,
          label = "OpenClaw App · Release planning",
          displayName = "Generated title",
        ),
      ) { "Main thread" },
    )
    assertEquals(
      "Generated title",
      sessionPresentationTitle(
        ChatSessionEntry(key = dashboardKey, updatedAtMs = null, displayName = "Generated title", localFallbackTitle = "Local device"),
      ) { "Main thread" },
    )
    assertEquals(
      "Generated title",
      sessionPresentationTitle(
        ChatSessionEntry(
          key = "agent:main:node-1234567890ab",
          updatedAtMs = null,
          autoLabel = "OpenClaw App · Pixel · 1234567890ab",
          displayName = "Generated title",
          localFallbackTitle = "Local device",
        ),
      ) { "Main thread" },
    )
    assertEquals(
      "OpenClaw App · Pixel · 1234567890ab",
      sessionPresentationTitle(
        ChatSessionEntry(
          key = "agent:main:node-1234567890ab",
          updatedAtMs = null,
          autoLabel = "OpenClaw App · Pixel · 1234567890ab",
          localFallbackTitle = "Local device",
        ),
      ) { "Main thread" },
    )
    assertEquals(
      "Local device",
      sessionPresentationTitle(ChatSessionEntry(key = "agent:main:node-device", updatedAtMs = null, localFallbackTitle = "  Local device  ")) { "Unnamed" },
    )
    assertEquals(
      "Unnamed",
      sessionPresentationTitle(ChatSessionEntry(key = "agent:main:node-device", updatedAtMs = null, localFallbackTitle = "  ")) { "Unnamed" },
    )
    val manualLabels =
      listOf(
        "OpenClaw App",
        "OpenClaw App · 1234567890ab",
        "OpenClaw App · Pixel · 1234567890ab",
        "OpenClaw App · Release planning · 1234567890ab",
      )
    for (manualLabel in manualLabels) {
      assertEquals(
        manualLabel,
        sessionPresentationTitle(
          ChatSessionEntry(
            key = "agent:main:node-1234567890ab",
            updatedAtMs = null,
            label = manualLabel,
            autoLabel = "OpenClaw App · Pixel · 1234567890ab",
            displayName = "Generated title",
            localFallbackTitle = "Local device",
          ),
        ) { "Main thread" },
      )
    }
    assertEquals(
      "New chat",
      sessionPresentationTitle(ChatSessionEntry(key = dashboardKey, updatedAtMs = null)) { "Main thread" },
    )
    assertEquals(
      "Main thread",
      sessionPresentationTitle(ChatSessionEntry(key = "agent:main:main", updatedAtMs = null)) { "Main thread" },
    )
    assertEquals(
      "New chat",
      sessionPresentationTitle(ChatSessionEntry(key = "agent:main:main", updatedAtMs = null)) { "New chat" },
    )
  }

  @Test
  fun activityAndUnreadFiltersPutDecisionsFirstWithoutLosingChildSessions() {
    val asking = session("child", spawnedBy = "parent").copy(updatedAtMs = 1)
    val rows =
      listOf(
        session("parent").copy(updatedAtMs = 5),
        asking,
        session("pinned", pinned = true).copy(updatedAtMs = 2),
        session("working", hasActiveRun = true, unread = true).copy(updatedAtMs = 4),
        session("unread", unread = true).copy(updatedAtMs = 3),
      )

    fun keys(filter: SessionFilter) = resolveSessionBrowserEntries(rows, "", filter, needsDecision = { it == asking }).map { it.key }

    assertEquals(listOf("child", "pinned", "parent", "working", "unread"), keys(SessionFilter.Recent))
    assertEquals(listOf("child", "working"), keys(SessionFilter.Activity))
    assertEquals(listOf("working", "unread"), keys(SessionFilter.Unread))
    assertEquals(SessionSignal.Working, rows[3].signal())
    assertEquals(
      SessionBoardColumns(needsYou = listOf(asking), working = listOf(rows[3]), recent = listOf(rows[0], rows[2], rows[4])),
      sessionBoardColumns(rows) { it == asking },
    )
    val sections = buildSessionTreeSections(rows, decisionKeys = setOf("child"))
    assertEquals(listOf("parent", "child"), sections.first().entries.map { it.session.key })
    assertEquals(1, sections.sumOf { section -> section.entries.count { it.session.key == "parent" } })
  }

  @Test
  fun sessionTimesUseTheClockThenYesterdayAndWeekdays() {
    val now = Instant.parse("2026-05-14T12:00:00Z").toEpochMilli()

    fun label(at: String) = sessionTimeLabel(Instant.parse(at).toEpochMilli(), now, use24Hour = false, zone = ZoneOffset.UTC, locale = Locale.US)

    assertEquals("9:40", label("2026-05-14T09:40:00Z"))
    assertEquals("Yesterday", label("2026-05-13T23:59:00Z"))
    assertEquals("Mon", label("2026-05-11T09:00:00Z"))
  }

  @Test
  fun relativeTimeUsesCatalogBackedCompactLabels() {
    val now = 10_000_000L

    assertEquals("now", relativeSessionTime(updatedAtMs = now, nowMs = now))
    assertEquals("5m", relativeSessionTime(updatedAtMs = now - 5 * 60_000L, nowMs = now))
    assertEquals("3h", relativeSessionTime(updatedAtMs = now - 3 * 60 * 60_000L, nowMs = now))
    assertEquals("2d", relativeSessionTime(updatedAtMs = now - 2 * 24 * 60 * 60_000L, nowMs = now))
  }

  @Test
  fun groupingAPlacedChatSendsItsExpectedPlacement() {
    val chat = session("agent:ops:dashboard:chat").copy(sessionId = "session-chat")
    val loose = chat.let { it.folderPatch("Work", it.placement()) }
    val removed = chat.copy(category = "Work").let { it.folderPatch(null, it.placement()) }
    val placed = chat.copy(sidebarParentKey = "agent:ops:dashboard:project").let { it.folderPatch("Work", it.placement()) }

    assertEquals(ChatSessionPatch(key = chat.key, ownerAgentId = chat.ownerAgentId, category = "Work"), loose)
    assertEquals(ChatSessionPatch(key = chat.key, ownerAgentId = chat.ownerAgentId, clearCategory = true), removed)
    assertEquals(
      loose.copy(expectedSessionId = "session-chat", expectedSidebarParentKey = "agent:ops:dashboard:project"),
      placed,
    )
  }

  @Test
  fun changingTheGroupOfAPlacedChatKeepsItsParent() {
    val chat =
      session("agent:ops:dashboard:chat")
        .copy(sessionId = "session-chat", sidebarParentKey = "agent:ops:dashboard:project", category = "Home")

    val moved =
      ChatSessionPatch(
        key = chat.key,
        ownerAgentId = chat.ownerAgentId,
        category = "Work",
        expectedSessionId = "session-chat",
        expectedSidebarParentKey = "agent:ops:dashboard:project",
        expectedCategory = "Home",
      )

    assertEquals(moved, chat.let { it.folderPatch("Work", it.placement()) })
    assertEquals(moved.copy(category = null, clearCategory = true), chat.let { it.folderPatch(null, it.placement()) })
  }

  @Test
  fun groupingAChatWithAHiddenParentNamesTheRowInsteadOfTheParent() {
    val hidden = session("agent:ops:dashboard:chat").copy(sessionId = "session-chat", updatedAtMs = 42, sidebarRoot = true, sidebarParentHidden = true)
    val grouped =
      ChatSessionPatch(
        key = hidden.key,
        ownerAgentId = hidden.ownerAgentId,
        category = "Work",
        expectedSessionId = "session-chat",
        expectedSidebarParentHiddenAt = 42,
      )

    assertEquals(grouped, hidden.let { it.folderPatch("Work", it.placement()) })
    assertEquals(
      grouped.copy(expectedCategory = "Home", expectedSidebarParentHiddenAt = null),
      hidden.copy(category = "Home").let { it.folderPatch("Work", it.placement()) },
    )
  }

  @Test
  fun aNewFolderKeepsThePlaceShownBeforeNaming() {
    val shown =
      session("agent:ops:dashboard:chat")
        .copy(sessionId = "session-chat", sidebarParentKey = "agent:ops:dashboard:project", category = "Home")
    val moved = shown.copy(sidebarParentKey = "agent:ops:dashboard:other", category = null)
    val patches = mutableListOf<ChatSessionPatch>()
    val actions = SessionActions(CoroutineScope(Dispatchers.Unconfined), { "gateway-a" }, { patches.add(it) })

    actions.openMenu(shown)
    actions.show(SessionSheet.Folder)
    actions.showNewFolder(shown)
    val target = sessionActionTargetFromSavedState(requireNotNull(actions.target).toSavedState())
    assertEquals(actions.target, target)
    actions.commit(moved.folderPatch("Work", target.placement))

    assertEquals(listOf(shown.folderPatch("Work", shown.placement())), patches)
  }

  @Test
  fun savedActionTargetsKeepMissingValues() {
    val plain = SessionActionTarget(null, "agent:main:device", null)
    val hidden = SessionActionTarget("gateway-a", "custom", "agent-a", SessionPlacement("session-a", null, null, 42))

    assertEquals(plain, sessionActionTargetFromSavedState(plain.toSavedState()))
    assertEquals(hidden, sessionActionTargetFromSavedState(hidden.toSavedState()))
  }

  @Test
  fun namesAreLimitedToWhatTheGatewayAccepts() {
    assertEquals(false, sessionNameTooLong(" ${"x".repeat(512)} "))
    assertEquals(true, sessionNameTooLong("x".repeat(513)))
  }

  @Test
  fun groupsPinnedThenAlphabeticalCategoriesThenUngrouped() {
    val sections =
      groupSessionEntries(
        listOf(
          session("loose"),
          session("zeta", category = "Zeta"),
          session("pinned-grouped", category = "Alpha", pinned = true),
          session("alpha", category = "Alpha"),
          session("pinned", pinned = true),
        ),
      )

    assertEquals(listOf("Pinned", "Alpha", "Zeta", "Ungrouped"), sections.map { it.title })
    assertEquals(listOf("pinned-grouped", "pinned"), sections[0].entries.map { it.key })
    assertEquals(listOf("alpha"), sections[1].entries.map { it.key })
    assertEquals(listOf("zeta"), sections[2].entries.map { it.key })
    assertEquals(listOf("loose"), sections[3].entries.map { it.key })
  }

  @Test
  fun omitsUngroupedHeaderWhenNoCategoriesExist() {
    val sections = groupSessionEntries(listOf(session("one"), session("two")))

    assertEquals(listOf<String?>(null), sections.map { it.title })
    assertEquals(listOf("one", "two"), sections.single().entries.map { it.key })
  }

  @Test
  fun pinnedSessionsAppearOnlyInPinnedSection() {
    val sections = groupSessionEntries(listOf(session("pinned", category = "Work", pinned = true)))

    assertEquals(listOf("Pinned"), sections.map { it.title })
    assertEquals(listOf("pinned"), sections.single().entries.map { it.key })
  }

  @Test
  fun knownGroupsRenderEmptyCategorySectionsInAlphabeticalMerge() {
    val sections =
      groupSessionEntries(
        listOf(session("alpha", category = "Alpha"), session("loose")),
        knownGroups = listOf(" Beta ", "beta", "alpha", "", "  "),
      )

    // Blank names drop, "beta" dedupes against " Beta ", and "alpha" merges into the populated section.
    assertEquals(listOf("Alpha", "Beta", "Ungrouped"), sections.map { it.title })
    assertEquals(listOf(true, true, false), sections.map { it.isCategory })
    assertEquals(listOf("alpha"), sections[0].entries.map { it.key })
    assertEquals(emptyList<String>(), sections[1].entries.map { it.key })
    assertEquals(listOf("loose"), sections[2].entries.map { it.key })
  }

  @Test
  fun knownGroupsAloneDoNotCreateSectionsWithoutSessions() {
    assertEquals(emptyList<SessionSection>(), groupSessionEntries(emptyList(), knownGroups = listOf("Beta")))
  }

  @Test
  fun pinnedAndUngroupedSectionsAreNotCategories() {
    val sections =
      groupSessionEntries(
        listOf(session("pinned", pinned = true), session("grouped", category = "Work"), session("loose")),
      )

    assertEquals(listOf("Pinned", "Work", "Ungrouped"), sections.map { it.title })
    assertEquals(listOf(false, true, false), sections.map { it.isCategory })
  }

  @Test
  fun projectsVisibleChildrenUnderParentsAndPrefersParentSessionKey() {
    val rows =
      buildSessionTreeSections(
        listOf(
          session("parent"),
          session("child", parentSessionKey = "parent", spawnedBy = "controller-parent"),
          session("grandchild", spawnedBy = "child"),
          session("controller-parent"),
        ),
      ).single()
        .entries

    assertEquals(listOf("parent", "child", "grandchild", "controller-parent"), rows.map { it.session.key })
    assertEquals(listOf(0, 1, 2, 0), rows.map { it.depth })
    assertEquals(listOf(true, true, false, false), rows.map { it.hasChildren })
  }

  @Test
  fun ordinaryNewChatsStayIndependentOfHomeAndPreviousChats() {
    for (parent in listOf(
      session("agent:ops:custom-home", pinned = true).copy(isMain = true),
      session("agent:ops:node-android", pinned = true),
      session("agent:ops:dashboard:previous", pinned = true),
    )) {
      val chat =
        session("agent:ops:dashboard:new", parentSessionKey = parent.key).copy(
          createdVia = "operator",
          spawnDepth = 0,
        )
      val sections = buildSessionTreeSections(listOf(parent, chat), collapsedSessionKeys = setOf(parent.key))

      assertEquals(parent.key, listOf("Pinned", "Ungrouped"), sections.map { it.title })
      assertEquals(listOf(parent.key), sections[0].entries.map { it.session.key })
      assertEquals(listOf(chat.key), sections[1].entries.map { it.session.key })
      assertEquals(0, sections[1].entries.single().depth)
      assertEquals(chat, sections[1].entries.single().session)
    }
  }

  @Test
  fun placedChatsNestWhereTheyWereFiledRegardlessOfTheirOrigin() {
    val origin = session("agent:ops:dashboard:origin")
    val project = session("agent:ops:dashboard:project")
    val chat =
      session("agent:ops:dashboard:chat", parentSessionKey = origin.key).copy(
        createdVia = "operator",
        spawnDepth = 0,
        sidebarRoot = false,
      )

    fun parentOf(child: ChatSessionEntry) = sessionParentLinks(listOf(origin, project, child))[child.key]

    assertNull(parentOf(chat))
    assertEquals(origin.key, parentOf(chat.copy(sidebarParentKey = origin.key)))
    val placed = chat.copy(sidebarParentKey = project.key)
    assertEquals(project.key, parentOf(placed))
    assertNull(parentOf(placed.copy(sidebarRoot = true)))
    assertNull(parentOf(placed.copy(createdVia = null, sidebarParentKey = "agent:ops:dashboard:unloaded")))
  }

  @Test
  fun forksSubagentsWorktreesAndUnknownSessionsKeepTheirNesting() {
    val home = session("agent:ops:custom-home").copy(isMain = true)
    val chat =
      session("agent:ops:dashboard:new", parentSessionKey = home.key).copy(
        createdVia = "operator",
        spawnDepth = 0,
      )
    val children =
      listOf(
        "worktree" to chat.copy(worktreeId = "worktree-1"),
        "delegation" to chat.copy(spawnDepth = 1),
        "spawn" to chat.copy(spawnedBy = home.key),
        "fork" to chat.copy(forkedFromParent = true),
        "subagent" to chat.copy(classification = "subagent"),
        "missing provenance" to chat.copy(createdVia = null),
        "missing depth" to chat.copy(spawnDepth = null),
      )
    for ((name, child) in children) {
      val rows = buildSessionTreeSections(listOf(home, child)).single().entries
      assertEquals(name, listOf(home.key, child.key), rows.map { it.session.key })
      assertEquals(name, listOf(0, 1), rows.map { it.depth })
    }
  }

  @Test
  fun collapsedParentHidesOnlyItsDescendants() {
    val entries = listOf(session("parent"), session("child", spawnedBy = "parent"), session("sibling"))

    val collapsed = buildSessionTreeSections(entries, collapsedSessionKeys = setOf("parent")).single().entries
    val expanded = buildSessionTreeSections(entries).single().entries

    assertEquals(listOf("parent", "sibling"), collapsed.map { it.session.key })
    assertEquals(listOf(true, false), collapsed.map { it.hasChildren })
    assertEquals(listOf("parent", "child", "sibling"), expanded.map { it.session.key })
  }

  @Test
  fun collapsedParentRetainsTransitiveActionableDescendantState() {
    val rows =
      buildSessionTreeSections(
        entries =
          listOf(
            session("parent"),
            session("current", spawnedBy = "parent"),
            session("running", spawnedBy = "current", hasActiveRun = true),
            session("unread", spawnedBy = "parent", unread = true),
            session("failed", spawnedBy = "parent", status = "timeout"),
            session("attention", spawnedBy = "parent", attention = "approval", attentionExpiresAt = 20_000L),
            session("expired-attention", spawnedBy = "parent", attention = "question", attentionExpiresAt = 5_000L),
          ),
        collapsedSessionKeys = setOf("parent"),
        currentSessionKey = "current",
        nowMs = 10_000L,
      ).single()
        .entries

    assertEquals(listOf("parent"), rows.map { it.session.key })
    assertEquals(
      SessionDescendantState(
        containsCurrent = true,
        hasRunning = true,
        hasUnread = true,
        hasFailure = true,
        hasAttention = true,
      ),
      rows.single().descendantState,
    )
    assertEquals(SessionSignal.Decision, rows.single().descendantState.signal)
  }

  @Test
  fun collapsedParentUsesLiveActivityInsteadOfHistoricalRunStatus() {
    for ((status, flag, active) in listOf(
      Triple("running", false, false),
      Triple("done", true, false),
      Triple("running", null, true),
      Triple("queued", null, true),
      Triple("queued", false, false),
    )) {
      val parent =
        buildSessionTreeSections(
          entries = listOf(session("parent"), session("child", spawnedBy = "parent", status = status, hasActiveRun = flag)),
          collapsedSessionKeys = setOf("parent"),
        ).single().entries.single()
      assertEquals("status=$status flag=$flag", active, parent.descendantState.hasRunning)
    }
  }

  @Test
  fun sessionStatusExpiryReschedulesAfterEarlyWakeAndSelectsTheNextExpiry() =
    runBlocking {
      val entries =
        listOf(
          session("first", attention = "question", attentionExpiresAt = 100L),
          session("second", attention = "approval", attentionExpiresAt = 200L),
          session("sleeping").copy(snoozedUntil = 150L),
        )
      var nowMs = 90L
      val waits = mutableListOf<Long>()

      assertEquals(100L, nextSessionStatusExpiry(entries, nowMs))
      val reachedAt =
        awaitSessionStatusExpiry(
          expiry = 100L,
          nowMs = { nowMs },
          wait = { duration ->
            waits += duration
            nowMs += if (waits.size == 1) duration - 1L else duration
          },
        )

      assertEquals(listOf(10L, 1L), waits)
      assertEquals(100L, reachedAt)
      assertEquals(150L, nextSessionStatusExpiry(entries, reachedAt))
      assertEquals(200L, nextSessionStatusExpiry(entries, 150L))
      assertEquals(null, nextSessionStatusExpiry(entries, 200L))
    }

  @Test
  fun collapsedParentRetainsGatewayRunningDescendantSignalBeforeChildrenLoad() {
    val parent =
      buildSessionTreeSections(
        entries = listOf(session("parent", hasActiveSubagentRun = true)),
        collapsedSessionKeys = setOf("parent"),
      ).single()
        .entries
        .single()

    assertEquals(true, parent.descendantState.hasRunning)
  }

  @Test
  fun pinnedAndCategorizedChildrenRemainSectionRoots() {
    val sections =
      buildSessionTreeSections(
        listOf(
          session("parent"),
          session("pinned-child", pinned = true, spawnedBy = "parent"),
          session("grouped-child", category = "Work", spawnedBy = "parent"),
          session("plain-child", spawnedBy = "parent"),
        ),
      )

    assertEquals(listOf("Pinned", "Work", "Ungrouped"), sections.map { it.title })
    assertEquals(listOf("pinned-child"), sections[0].entries.map { it.session.key })
    assertEquals(listOf("grouped-child"), sections[1].entries.map { it.session.key })
    assertEquals(listOf("parent", "plain-child"), sections[2].entries.map { it.session.key })
    assertEquals(listOf(0, 1), sections[2].entries.map { it.depth })
  }

  @Test
  fun danglingAndCyclicParentsRemainVisibleExactlyOnce() {
    val rows =
      buildSessionTreeSections(
        listOf(
          session("dangling", spawnedBy = "missing"),
          session("self", parentSessionKey = "self"),
          session("cycle-a", spawnedBy = "cycle-b"),
          session("cycle-b", spawnedBy = "cycle-a"),
        ),
      ).single()
        .entries

    assertEquals(listOf("dangling", "self", "cycle-a", "cycle-b"), rows.map { it.session.key })
    assertEquals(listOf(0, 0, 0, 0), rows.map { it.depth })
    assertEquals(listOf(false, false, false, false), rows.map { it.hasChildren })
  }

  private fun session(
    key: String,
    category: String? = null,
    pinned: Boolean? = null,
    parentSessionKey: String? = null,
    spawnedBy: String? = null,
    hasActiveRun: Boolean? = null,
    hasActiveSubagentRun: Boolean? = null,
    unread: Boolean? = null,
    status: String? = null,
    attention: String? = null,
    attentionExpiresAt: Long = 0L,
  ): ChatSessionEntry =
    ChatSessionEntry(
      key = key,
      updatedAtMs = null,
      category = category,
      pinned = pinned,
      parentSessionKey = parentSessionKey,
      spawnedBy = spawnedBy,
      hasActiveRun = hasActiveRun,
      hasActiveSubagentRun = hasActiveSubagentRun,
      unread = unread,
      status = status,
      agentStatus = attention?.let { ChatSessionAgentStatus("Waiting", attentionExpiresAt, it) },
    )
}
