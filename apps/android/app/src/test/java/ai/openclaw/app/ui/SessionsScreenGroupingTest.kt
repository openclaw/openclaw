package ai.openclaw.app.ui

import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.chat.ChatSessionAgentStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionsScreenGroupingTest {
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
      query: String = "",
    ) = resolveSessionBrowserEntries(rows, selected, filter, recentFirst = true, nowMs = nowMs, searchQuery = query).map { it.key }

    assertEquals(ordinaryKeys, keys(SessionFilter.Recent))
    assertEquals(helperKeys, keys(SessionFilter.Automations))
    assertEquals(helperKeys, keys(SessionFilter.Recent, rows = helpers, query = "active-memory"))
    assertEquals(emptyList<String>(), keys(SessionFilter.Recent, rows = helpers, query = "   "))
    val searchRows =
      listOf(
        ordinary.first(),
        helpers[0],
        helpers[1].copy(archived = true),
        helpers[2].copy(snoozedUntil = nowMs + 1_000),
        session("agent:main:main").copy(isMain = true, createdActorType = "system", createdVia = "cron"),
        session("agent:main:cron:daily"),
        session("system").copy(createdActorType = "system"),
      )
    assertEquals(listOf(current, helperKeys.first(), "agent:main:main"), keys(SessionFilter.Recent, rows = searchRows, query = "recall"))
    assertEquals(ordinaryKeys.sorted(), sidebarRecentSessions(entries, current, nowMs).map { it.key })
    for (helper in helpers) {
      assertEquals(helper.key, ordinaryKeys + helper.key, keys(SessionFilter.Recent, helper.key))
      assertEquals(listOf(helper.key), keys(SessionFilter.Current, helper.key))
      assertEquals(
        ordinaryKeys,
        keys(SessionFilter.Recent, helper.key, ordinary + helper.copy(snoozedUntil = nowMs + 1_000)),
      )
    }
    val namedHelper = helpers.first().copy(label = "Recall", displayName = "Recall", createdActorType = "human")
    assertEquals(ordinaryKeys, keys(SessionFilter.Recent, rows = ordinary + namedHelper))
    assertEquals(listOf(namedHelper.key), keys(SessionFilter.Automations, rows = ordinary + namedHelper))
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
    ) = resolveSessionBrowserEntries(entries, current, filter, recentFirst = true, nowMs = time).map { it.key }

    assertEquals(listOf("active", "expired"), keys(SessionFilter.Recent))
    assertEquals(listOf("sleeping"), keys(SessionFilter.Snoozed))
    val sleeping = entries[1]
    val writable = PersonalSessionPinAccess.Verified(ownSessionsOnly = false)
    assertEquals(null, writable.nextSessionPin(sleeping, nowMs + 999))
    assertEquals(true, writable.nextSessionPin(sleeping, nowMs + 1_000))
    assertEquals(null, PersonalSessionPinAccess.ReadOnly.nextSessionPin(sleeping, nowMs + 1_000))
    assertEquals(false, writable.copy(savedKeys = setOf(sleeping.key)).nextSessionPin(sleeping.copy(pinned = false), nowMs))
    assertEquals(emptyList<String>(), keys(SessionFilter.Current, current = "sleeping"))
    assertEquals(listOf("expired"), keys(SessionFilter.Current, current = "expired"))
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
  fun relativeTimeUsesCatalogBackedCompactLabels() {
    val now = 10_000_000L

    assertEquals("now", relativeSessionTime(updatedAtMs = now, nowMs = now))
    assertEquals("5m", relativeSessionTime(updatedAtMs = now - 5 * 60_000L, nowMs = now))
    assertEquals("3h", relativeSessionTime(updatedAtMs = now - 3 * 60 * 60_000L, nowMs = now))
    assertEquals("2d", relativeSessionTime(updatedAtMs = now - 2 * 24 * 60 * 60_000L, nowMs = now))
  }

  @Test
  fun sessionActionTargetKeepsTheOwnerCapturedWhenTheDialogOpened() {
    val target =
      ChatSessionEntry(
        key = "custom",
        updatedAtMs = null,
        ownerAgentId = "agent-a",
        label = "Original",
      ).toActionTarget("gateway-a")
    val refreshed =
      ChatSessionEntry(
        key = "custom",
        updatedAtMs = null,
        ownerAgentId = "agent-b",
        label = "Replacement",
      )

    assertEquals("gateway-a", target.gatewayStableId)
    assertEquals("agent-a", target.ownerAgentId)
    assertEquals("Original", target.label)
    assertEquals("gateway-a:agent-a:custom", target.stateKey)
    assertEquals(true, target.matchesGateway("gateway-a"))
    assertEquals(false, target.matchesGateway("gateway-b"))
    assertEquals("agent-b", refreshed.ownerAgentId)
  }

  @Test
  fun sessionActionTargetSavedStatePreservesOwnerAndNullableLabels() {
    val full = SessionActionTarget("gateway-a", "custom", "agent-a", "", "Display", "agent-a-project", "session-a", "Work")
    val ungrouped = full.copy(placedSessionId = null, placedCategory = null)
    val sparse = SessionActionTarget(null, "agent:main:device", null, null, null)

    assertEquals(full, sessionActionTargetFromSavedState(full.toSavedState()))
    assertEquals(ungrouped, sessionActionTargetFromSavedState(ungrouped.toSavedState()))
    val hidden = full.copy(placedParentKey = null, placedCategory = null, placedHiddenAt = 42)
    assertEquals(hidden, sessionActionTargetFromSavedState(hidden.toSavedState()))
    val hiddenGrouped = full.copy(placedParentKey = null)
    assertEquals(hiddenGrouped, sessionActionTargetFromSavedState(hiddenGrouped.toSavedState()))
    assertEquals(sparse, sessionActionTargetFromSavedState(sparse.toSavedState()))
    assertEquals(9, sparse.toSavedState().size)
  }

  @Test
  fun groupingAPlacedChatSendsItsExpectedPlacement() {
    val chat = session("agent:ops:dashboard:chat").copy(sessionId = "session-chat")
    val loose = chat.toActionTarget(null).groupPatch("Work")
    val removed = chat.copy(category = "Work").toActionTarget(null).groupPatch(null)
    val placed = chat.copy(sidebarParentKey = "agent:ops:dashboard:project").toActionTarget(null).groupPatch("Work")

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

    assertEquals(moved, chat.toActionTarget(null).groupPatch("Work"))
    assertEquals(moved.copy(category = null, clearCategory = true), chat.toActionTarget(null).groupPatch(null))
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

    assertEquals(grouped, hidden.toActionTarget(null).groupPatch("Work"))
    assertEquals(
      grouped.copy(expectedCategory = "Home", expectedSidebarParentHiddenAt = null),
      hidden.copy(category = "Home").toActionTarget(null).groupPatch("Work"),
    )
  }

  @Test
  fun namesAreLimitedToWhatTheGatewayAccepts() {
    assertEquals(false, sessionNameTooLong(" ${"x".repeat(512)} "))
    assertEquals(true, sessionNameTooLong("x".repeat(513)))
  }

  @Test
  fun sessionActionTargetSavedStateRejectsMissingIdentity() {
    assertEquals(null, sessionActionTargetFromSavedState(emptyList()))
    assertEquals(
      null,
      sessionActionTargetFromSavedState(listOf("1", "gateway-a", "", "0", "", "0", "", "0", "")),
    )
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
    assertEquals(
      "Needs attention · Thread failed · Current thread · Running · Unread",
      rows.single().descendantState.presentationLabel(),
    )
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
