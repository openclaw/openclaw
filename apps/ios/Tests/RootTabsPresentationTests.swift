import OpenClawKit
import OpenClawProtocol
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct RootTabsPresentationTests {
    @Test func `notification switch is on only when iOS allows alerts and this iPhone is set up`() {
        #expect(NotificationDeliveryChoice.isOn(
            authorization: .authorized, servingEnabled: true, usesHostedRelay: true, disclosureAccepted: true))
        #expect(NotificationDeliveryChoice.isOn(
            authorization: .provisional, servingEnabled: true, usesHostedRelay: false, disclosureAccepted: false))
        #expect(!NotificationDeliveryChoice.isOn(
            authorization: .authorized, servingEnabled: false, usesHostedRelay: false, disclosureAccepted: true))
        #expect(!NotificationDeliveryChoice.isOn(
            authorization: .authorized, servingEnabled: true, usesHostedRelay: true, disclosureAccepted: false))
        #expect(!NotificationDeliveryChoice.isOn(
            authorization: .denied, servingEnabled: true, usesHostedRelay: false, disclosureAccepted: true))
        #expect(!NotificationDeliveryChoice.isOn(
            authorization: .notDetermined, servingEnabled: true, usesHostedRelay: false, disclosureAccepted: true))
    }

    @Test func `failed notification registration stays on and recovers after a retry`() {
        let failed = NotificationDeliveryInputs(
            gatewayConnected: true, hasDeviceToken: true, registrationSubmitted: false)
        #expect(NotificationDeliveryState.resolve(choiceOn: true, inputs: failed) == .notReady)
        var retried = failed
        retried.registrationSubmitted = true
        #expect(NotificationDeliveryState.resolve(choiceOn: true, inputs: retried) == .ready)
        #expect(NotificationDeliveryState.resolve(choiceOn: false, inputs: failed) == .off)
        #expect(NotificationDeliveryState.resolve(
            choiceOn: true,
            inputs: .init(gatewayConnected: false, hasDeviceToken: true, registrationSubmitted: false))
            == .waitingForGateway)
        #expect(NotificationDeliveryState.resolve(
            choiceOn: true,
            inputs: .init(gatewayConnected: true, hasDeviceToken: false, registrationSubmitted: false))
            == .waitingForApple)
    }

    @Test func `sidebar destinations resolve to native screens or dashboard routes`() {
        let expected: [RootTabs.SidebarDestination: RootTabs.SidebarScreen] = [
            .chat: .chat, .sessions: .sessions,
            .files: .files, .desktop: .desktop, .terminal: .terminal,
            .settings: .chat, .gateway: .chat,
            .activity: .dashboard("/activity"), .workboard: .dashboard("/workboard"),
            .systems: .dashboard("/systems"),
            .skillWorkshop: .dashboard("/skills/workshop"), .instances: .dashboard("/settings/devices"),
            .usage: .usage,
            .cron: .automations,
        ]
        #expect(Set(expected.keys) == Set(RootTabs.SidebarDestination.allCases))
        let sheetPaths: [RootTabs.SidebarDestination: [SettingsRoute]] = [.settings: [], .gateway: [.gateway]]
        for destination in RootTabs.SidebarDestination.allCases {
            #expect(destination.settingsSheetPath == sheetPaths[destination])
            #expect(expected[destination] == destination.rootScreen)
            if case let .dashboard(path) = destination.rootScreen {
                #expect(DashboardRouteMap.isValidSameAppPath(path))
            }
        }
    }

    @Test func `dashboard deep link requests root navigation`() async throws {
        let appModel = NodeAppModel()
        let initialRequestID = appModel.dashboardNavigationRequestID
        let url = try #require(URL(string: "openclaw://dashboard"))

        await appModel.handleDeepLink(url: url)

        #expect(appModel.dashboardNavigationRequestID == initialRequestID + 1)
        #expect(appModel.consumeDashboardNavigationRequest(appModel.dashboardNavigationRequestID))
        #expect(!appModel.consumeDashboardNavigationRequest(appModel.dashboardNavigationRequestID))
    }

    @Test func `sidebar gateway label ignores empty identity values`() {
        #expect(RootSidebar.gatewayName(serverName: "  ", remoteAddress: " gateway.example ") == "gateway.example")
        #expect(RootSidebar.gatewayName(serverName: "Gateway", remoteAddress: "fallback") == "Gateway")
        #expect(RootSidebar.gatewayName(serverName: nil, remoteAddress: "\n") == "Connection")
    }

    @Test func `slash new rejected after submission preserves the source composer`() async throws {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        let owner = appModel.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            appModel.focusChatSession(nil)
        }
        appModel.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        let sourceKey = "agent:main:slash-new-test"
        appModel.openChat(sessionKey: sourceKey)
        owner.sync(appModel: appModel)
        let chat = try #require(owner.viewModel)
        await chat.composerDraftSync.load?.value
        chat.input = " /new "
        let send = try #require(chat.send())

        appModel.applyGatewayAgentRoster([])
        await send.value

        #expect(appModel.chatSessionKey == sourceKey)
        #expect(chat.input == " /new ")
        #expect(appModel.toasts.current?.toast.text ==
            "No agents available. Ask your admin for access.")

        appModel.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        #expect(appModel.chatSessionKey == sourceKey)
        #expect(chat.input == " /new ")
        await chat.send()?.value
        #expect(owner.viewModel?.isNewChatDraft == true)
        #expect(owner.viewModel?.input == "")
        #expect(appModel.chatSessionKey != sourceKey)
    }

    @Test func `new chat blocked by an attachment preserves the composer and explains recovery`() async throws {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        let owner = appModel.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            appModel.focusChatSession(nil)
        }
        appModel.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        let sourceKey = "agent:main:attachment-refusal-test"
        appModel.openChat(sessionKey: sourceKey)
        owner.sync(appModel: appModel)
        let chat = try #require(owner.viewModel)
        await chat.composerDraftSync.load?.value
        let attachment = OpenClawPendingAttachment(
            url: nil, data: Data([1]), fileName: "test.pdf", mimeType: "application/pdf", preview: nil)
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "A quote", senderLabel: "Main")
        chat.input = "File caption"
        chat.replyTarget = excerpt
        chat.attachments = [attachment]
        var accepted = false

        #expect(!appModel.requestNewChat(from: chat) { accepted = true })

        #expect(!accepted)
        #expect(owner.viewModel === chat)
        #expect(appModel.chatSessionKey == sourceKey)
        #expect(chat.input == "File caption")
        #expect(chat.replyTarget == excerpt)
        #expect(chat.attachments.map(\.id) == [attachment.id])
        #expect(appModel.toasts.current?.toast.text ==
            "Remove attachments or wait for delivery to resolve before starting a new chat")
    }

    @Test func `new chat explains a creation in progress or a stale source without accepting`() async throws {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        let owner = appModel.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            appModel.focusChatSession(nil)
        }
        appModel.applyGatewayAgentRoster([AgentSummary(id: "main", name: "Main")])
        let sourceKey = "agent:main:in-progress-refusal-test"
        appModel.openChat(sessionKey: sourceKey)
        owner.sync(appModel: appModel)
        let chat = try #require(owner.viewModel)
        await chat.composerDraftSync.load?.value
        chat.input = "Unsent message"
        var accepted = false

        chat.isCreatingSession = true
        #expect(!appModel.requestNewChat(from: chat) { accepted = true })
        #expect(appModel.toasts.current?.toast.text == "Creating a chat. Wait, then try again.")
        #expect(appModel.chatSessionKey == sourceKey)
        #expect(chat.input == "Unsent message")
        chat.isCreatingSession = false

        chat.retireQuestionAuthority()
        let currentKey = "agent:main:current-refusal-test"
        appModel.openChat(sessionKey: currentKey)
        owner.sync(appModel: appModel)
        try #require(owner.viewModel !== chat)
        #expect(!appModel.requestNewChat(from: chat) { accepted = true })
        #expect(appModel.toasts.current?.toast.text == "Chat changed. Try again in the current chat.")
        #expect(appModel.chatSessionKey == currentKey)
        #expect(!accepted)
    }

    @Test func `session roster loads every gateway page beyond the former thousand-row ceiling`() async throws {
        let entries = (0..<1205).map { Self.sessionEntry(key: "session-\($0)") }
        var offsets: [Int] = []

        let snapshot = try await ChatSessionRosterSnapshot.collect { offset in
            offsets.append(offset)
            let page = Array(entries.dropFirst(offset).prefix(200))
            let nextOffset = offset + page.count
            return OpenClawChatSessionsListResponse(
                ts: nil,
                path: nil,
                count: page.count,
                totalCount: entries.count,
                offset: offset,
                nextOffset: nextOffset < entries.count ? nextOffset : nil,
                hasMore: nextOffset < entries.count,
                defaults: nil,
                sessions: page)
        }

        #expect(offsets == [0, 200, 400, 600, 800, 1000, 1200])
        #expect(snapshot.sessions.count == 1205)
        #expect(snapshot.sessions.last?.key == "session-1204")
        #expect(snapshot.totalCount == 1205)
        #expect(snapshot.isComplete)
    }

    @Test func `session roster bounds an endlessly advancing gateway snapshot without dropping rows`() async throws {
        var requestCount = 0

        let snapshot = try await ChatSessionRosterSnapshot.collect { offset in
            requestCount += 1
            guard requestCount <= 51 else { throw URLError(.networkConnectionLost) }
            let sessions = (offset..<(offset + 200)).map { Self.sessionEntry(key: "session-\($0)") }
            return OpenClawChatSessionsListResponse(
                ts: nil,
                path: nil,
                count: sessions.count,
                totalCount: offset + 400,
                offset: offset,
                nextOffset: offset + sessions.count,
                hasMore: true,
                defaults: nil,
                sessions: sessions)
        }

        #expect(requestCount == 50)
        #expect(snapshot.sessions.count == 10000)
        #expect(snapshot.sessions.last?.key == "session-9999")
        #expect(!snapshot.isComplete)
    }

    @Test func `session roster preserves successful pages when a later request fails`() async throws {
        let firstPage = (0..<200).map { Self.sessionEntry(key: "session-\($0)") }

        let snapshot = try await ChatSessionRosterSnapshot.collect { offset in
            guard offset == 0 else { throw URLError(.networkConnectionLost) }
            return OpenClawChatSessionsListResponse(
                ts: nil,
                path: nil,
                count: firstPage.count,
                totalCount: 350,
                offset: offset,
                nextOffset: firstPage.count,
                hasMore: true,
                defaults: nil,
                sessions: firstPage)
        }

        #expect(snapshot.sessions.count == 200)
        #expect(snapshot.totalCount == 350)
        #expect(!snapshot.isComplete)
        #expect(snapshot.incompleteLoadMessage == "Couldn’t load some sessions. Try again.")
    }

    @Test func `incomplete-load notice stays silent for complete and cached rosters`() {
        let rows = [Self.sessionEntry(key: "one")]
        let complete = ChatSessionRosterSnapshot(
            sessions: rows,
            isCached: false,
            totalCount: 1,
            isComplete: true)
        let cached = ChatSessionRosterSnapshot(sessions: rows, isCached: true, isComplete: false)
        let unknownTotal = ChatSessionRosterSnapshot(sessions: rows, isCached: false, isComplete: false)

        #expect(complete.incompleteLoadMessage == nil)
        #expect(cached.incompleteLoadMessage == nil)
        #expect(unknownTotal.incompleteLoadMessage == "Couldn’t load some sessions. Try again.")
    }

    @Test func `session roster rejects a nonadvancing gateway cursor without losing rows`() async throws {
        var requestCount = 0

        let snapshot = try await ChatSessionRosterSnapshot.collect { offset in
            requestCount += 1
            return OpenClawChatSessionsListResponse(
                ts: nil,
                path: nil,
                count: 1,
                totalCount: 2,
                offset: offset,
                nextOffset: offset,
                hasMore: true,
                defaults: nil,
                sessions: [Self.sessionEntry(key: "first")])
        }

        #expect(requestCount == 1)
        #expect(snapshot.sessions.map(\.key) == ["first"])
        #expect(!snapshot.isComplete)
    }

    @Test func `session roster propagates cancellation after a successful page`() async {
        await #expect(throws: CancellationError.self) {
            _ = try await ChatSessionRosterSnapshot.collect { offset in
                guard offset == 0 else { throw CancellationError() }
                return OpenClawChatSessionsListResponse(
                    ts: nil,
                    path: nil,
                    count: 1,
                    totalCount: 2,
                    offset: offset,
                    nextOffset: 1,
                    hasMore: true,
                    defaults: nil,
                    sessions: [Self.sessionEntry(key: "first")])
            }
        }
    }

    @Test func `failed cron attention ignores disabled jobs`() {
        #expect(RootSidebarModel.isFailedCronJob(Self.cronJob(enabled: true, status: "error")))
        #expect(!RootSidebarModel.isFailedCronJob(Self.cronJob(enabled: false, status: "error")))
        #expect(!RootSidebarModel.isFailedCronJob(Self.cronJob(enabled: true, status: "ok")))
    }

    @Test func `configured gateway bypasses launch request and stale onboarding markers`() {
        let route = RootTabs.startupPresentationRoute(
            gatewayConnected: false,
            hasConnectedOnce: false,
            onboardingComplete: false,
            hasExistingGatewayConfig: true,
            shouldPresentOnLaunch: true)

        #expect(route == .none)
    }

    @Test func `first gateway help requires a loaded empty registry and no configured route`() {
        #expect(!RootTabs.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: false, hasSavedGateway: nil, hasRuntimeOrLegacyGatewayConfig: false))
        #expect(!RootTabs.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: false, hasSavedGateway: true, hasRuntimeOrLegacyGatewayConfig: false))
        #expect(!RootTabs.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: false, hasSavedGateway: false, hasRuntimeOrLegacyGatewayConfig: true))
        #expect(!RootTabs.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: true, hasSavedGateway: false, hasRuntimeOrLegacyGatewayConfig: false))
        #expect(RootTabs.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: false, hasSavedGateway: false, hasRuntimeOrLegacyGatewayConfig: false))
    }

    @Test func `fresh install presents onboarding`() {
        let route = RootTabs.startupPresentationRoute(
            gatewayConnected: false,
            hasConnectedOnce: false,
            onboardingComplete: false,
            hasExistingGatewayConfig: false,
            shouldPresentOnLaunch: false)

        #expect(route == .onboarding)
    }

    @Test func `completed setup without gateway opens settings`() {
        let route = RootTabs.startupPresentationRoute(
            gatewayConnected: false,
            hasConnectedOnce: true,
            onboardingComplete: true,
            hasExistingGatewayConfig: false,
            shouldPresentOnLaunch: false)

        #expect(route == .settings)
    }

    @Test func `quick setup does not present when gateway already configured`() {
        let shouldPresent = RootTabs.shouldPresentQuickSetup(
            quickSetupDismissed: false,
            showOnboarding: false,
            hasPresentedSheet: false,
            gatewayConnected: false,
            hasExistingGatewayConfig: true,
            discoveredGatewayCount: 1)

        #expect(!shouldPresent)
    }

    @Test func `quick setup presents for fresh install with discovered gateway`() {
        let shouldPresent = RootTabs.shouldPresentQuickSetup(
            quickSetupDismissed: false,
            showOnboarding: false,
            hasPresentedSheet: false,
            gatewayConnected: false,
            hasExistingGatewayConfig: false,
            discoveredGatewayCount: 1)

        #expect(shouldPresent)
    }

    @Test func `quick setup does not present when already connected`() {
        let shouldPresent = RootTabs.shouldPresentQuickSetup(
            quickSetupDismissed: false,
            showOnboarding: false,
            hasPresentedSheet: false,
            gatewayConnected: true,
            hasExistingGatewayConfig: false,
            discoveredGatewayCount: 1)

        #expect(!shouldPresent)
    }

    @Test func `sidebar destinations match frozen page order`() {
        let destinationIDs = RootTabs.SidebarDestination.allCases.map(\.rawValue)

        #expect(RootTabs.sidebarDestinations == [
            .chat,
            .workboard,
            .usage,
            .cron,
            .sessions,
            .activity,
            .systems,
            .skillWorkshop,
            .instances,
            .files,
            .desktop,
            .terminal,
        ])
        #expect(destinationIDs == [
            "chat",
            "activity",
            "systems",
            "workboard",
            "skillWorkshop",
            "instances",
            "sessions",
            "files",
            "usage",
            "cron",
            "desktop",
            "terminal",
            "settings",
            "gateway",
        ])
        #expect(!destinationIDs.contains("agent"))
        #expect(RootTabs.sidebarDestinations.contains(.chat))
        #expect(!RootTabs.sidebarDestinations.contains(.settings))
        #expect(!RootTabs.sidebarDestinations.contains(.gateway))
    }

    @Test func `sidebar uses compact labels for long routes`() {
        #expect(RootTabs.SidebarDestination.settings.title == "Settings")
        #expect(RootTabs.SidebarDestination.gateway.title == "Settings / Gateway")
        #expect(RootTabs.SidebarDestination.gateway.sidebarTitle == "Connection")
    }

    @Test func `app launch defaults to chat destination`() {
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "unknown"]) == .chat)
    }

    @Test func `app launch uses requested destination before chat fallback`() {
        #expect(RootTabs
            .initialDestination(arguments: ["OpenClaw", "--openclaw-initial-destination", "overview"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-destination", "chat"]) == .chat)
        #expect(RootTabs
            .initialDestination(arguments: ["OpenClaw", "--openclaw-initial-destination", "agents"]) == .chat)
        #expect(RootTabs
            .initialDestination(arguments: ["OpenClaw", "--openclaw-initial-destination", "gateway"]) == .gateway)
        #expect(
            RootTabs.initialDestination(arguments: [
                "OpenClaw",
                "--openclaw-initial-tab",
                "unknown",
                "--openclaw-initial-destination",
                "activity",
            ]) == .activity)
    }

    @Test func `legacy initial tab aliases map directly to sidebar destinations`() {
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "control"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "overview"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "chat"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "talk"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "voice"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "agents"]) == .chat)
        #expect(RootTabs.initialDestination(arguments: ["OpenClaw", "--openclaw-initial-tab", "settings"]) == .settings)
    }

    @Test func `chat transport identity distinguishes unresolved and resolved agents`() {
        #expect(IOSChatViewModelOwner.transportAgentID(nil).isEmpty)
        #expect(IOSChatViewModelOwner.transportAgentID("   ").isEmpty)
        #expect(IOSChatViewModelOwner.transportAgentID(" Main ") == "main")
    }

    @Test func `chat keeps active voice capture stoppable while attachment ownership is pinned`() {
        #expect(ChatProTab.shouldExposeCaptureControl(
            isAttachmentOwnerPinned: true,
            isCaptureInFlight: true))
        #expect(!ChatProTab.shouldExposeCaptureControl(
            isAttachmentOwnerPinned: true,
            isCaptureInFlight: false))
        #expect(ChatProTab.shouldExposeCaptureControl(
            isAttachmentOwnerPinned: false,
            isCaptureInFlight: false))
    }

    @Test func `localized QR status matcher accepts positional placeholders`() {
        #expect(SettingsProTab.localizedFormat(
            "qr loaded. connecting to %1$@:%2$@...",
            matches: "qr loaded. connecting to gateway.local:18789..."))
        #expect(!SettingsProTab.localizedFormat(
            "qr loaded. connecting to %1$@:%2$@...",
            matches: "qr loaded. connecting to gateway.local..."))
    }

    @Test func `wide i pad portrait uses persistent sidebar`() {
        let mode = RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 1024, height: 1366),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular)

        #expect(mode == .split)
        #expect(RootTabs.sidebarVisibility(layoutMode: mode, splitPreference: nil))
    }

    @Test func `expanded phone space uses persistent sidebar`() {
        let mode = RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular)

        #expect(mode == .split)
        #expect(RootTabs.sidebarVisibility(layoutMode: mode, splitPreference: nil))
    }

    @Test func `i pad wide landscape uses visible split sidebar`() {
        let mode = RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 1366, height: 1024),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular)

        #expect(mode == .split)
        #expect(RootTabs.sidebarVisibility(layoutMode: mode, splitPreference: nil))
    }

    @Test(arguments: [CGFloat(400), 900, 1366])
    func `persistent sidebar threshold depends on width not height`(height: CGFloat) {
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 799, height: height),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular) == .drawer)
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 800, height: height),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular) == .split)
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 801, height: height),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular) == .split)
    }

    @Test(arguments: [CGFloat(744), 800, 852, 932, 1032, 1366])
    func `compact height and accessibility text retain single column navigation`(width: CGFloat) {
        let size = CGSize(width: width, height: 430)
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: size,
            horizontalSizeClass: .regular,
            verticalSizeClass: .compact) == .drawer)
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: size,
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular,
            usesAccessibilityText: true) == .drawer)
    }

    @Test(arguments: [CGFloat(800), 810, 820, 834, 1024, 1366])
    func `tablet split preserves minimum detail width`(width: CGFloat) {
        #expect(RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: width, height: 1180),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular) == .split)
        let sidebar = RootTabs.sidebarWidth(containerWidth: width, isDrawerLayout: false)
        #expect(sidebar >= 300 && sidebar <= 320)
        #expect(width - sidebar >= 500)
    }

    @Test func `compact width and unspecified traits keep drawer navigation`() {
        for (horizontal, vertical): (UserInterfaceSizeClass?, UserInterfaceSizeClass?) in [
            (.compact, .regular), (nil, .regular), (.regular, nil), (nil, nil),
        ] {
            #expect(RootTabs.sidebarLayoutMode(
                containerSize: CGSize(width: 951, height: 669),
                horizontalSizeClass: horizontal,
                verticalSizeClass: vertical) == .drawer)
        }
    }

    @Test func `split visibility preference survives an intervening drawer layout`() {
        for preference: Bool? in [nil, false, true] {
            let expected = preference ?? true
            #expect(RootTabs.sidebarVisibility(layoutMode: .split, splitPreference: preference) == expected)
            #expect(!RootTabs.sidebarVisibility(layoutMode: .drawer, splitPreference: preference))
            #expect(RootTabs.sidebarVisibility(layoutMode: .split, splitPreference: preference) == expected)
        }
    }

    @Test func `i pad split sidebar width stays usable`() {
        let width = RootTabs.sidebarWidth(containerWidth: 1366, isDrawerLayout: false)

        #expect(width >= RootTabs.sidebarSplitIdealWidth)
        #expect(width <= RootTabs.sidebarSplitMaximumWidth)
    }

    @Test func `initial sidebar visibility parses launch argument`() {
        #expect(
            RootTabs.requestedInitialSidebarVisibility(arguments: [
                "OpenClaw",
                "--openclaw-sidebar-visibility",
                "hidden",
            ]) == false)
        #expect(
            RootTabs.requestedInitialSidebarVisibility(arguments: [
                "OpenClaw",
                "--openclaw-sidebar-visibility",
                "visible",
            ]) == true)
        #expect(
            RootTabs.requestedInitialSidebarVisibility(arguments: [
                "OpenClaw",
                "--openclaw-sidebar-visibility",
                "unknown",
            ]) == nil)
    }

    @Test func `sidebar controls have stable accessibility identifiers`() {
        #expect(RootTabs.sidebarShowButtonAccessibilityIdentifier == "RootTabs.Sidebar.Show")
        #expect(RootTabs.sidebarHideButtonAccessibilityIdentifier == "RootTabs.Sidebar.Hide")
    }

    @Test func `i pad drawer sidebar width stays inside screen`() {
        let width = RootTabs.sidebarWidth(containerWidth: 744, isDrawerLayout: true)

        #expect(width >= 280)
        #expect(width <= RootTabs.sidebarDrawerMaximumWidth)
    }

    @Test func `phone drawer uses the wider cap when space allows`() {
        #expect(RootTabs.sidebarWidth(containerWidth: 402, isDrawerLayout: true) == 340)
    }

    @Test func `drawer beside the vertical bar fills the closed duo`() {
        #expect(RootTabs.sidebarWidth(containerWidth: 466, isDrawerLayout: true, fillsWindow: true) == 466)
    }

    @Test(arguments: [
        (CGFloat(951), false, CGFloat(476)),
        (951, true, nil),
        (1366, false, 683),
        (1366, true, 523),
    ] as [(CGFloat, Bool, CGFloat?)])
    func `artifact opens beside the chat when both stay readable`(
        window: CGFloat,
        isSidebarPresented: Bool,
        pane: CGFloat?)
    {
        let layout = RootArtifactLayout(
            containerWidth: window,
            sidebarWidth: RootTabs.sidebarWidth(containerWidth: window, isDrawerLayout: false),
            layoutMode: .split)
        let showsPane = layout.showsPane(isArtifactPresented: true, isSidebarPresented: isSidebarPresented)
        #expect((showsPane ? layout.paneWidth(isSidebarPresented: isSidebarPresented) : nil) == pane)
        #expect(!layout.showsPane(isArtifactPresented: false, isSidebarPresented: isSidebarPresented))
    }

    @Test func `artifact covers a window that shows one screen at a time`() {
        let layout = RootArtifactLayout(containerWidth: 669, sidebarWidth: 340, layoutMode: .drawer)
        #expect(!layout.showsPane(isArtifactPresented: true, isSidebarPresented: false))
    }

    @Test func `sidebar session accessibility names pin and unread state`() {
        #expect(RootSidebar.sessionAccessibilityValue(isPinned: false, isUnread: false).isEmpty)
        #expect(RootSidebar.sessionAccessibilityValue(isPinned: true, isUnread: false) == "Pinned")
        #expect(RootSidebar.sessionAccessibilityValue(isPinned: false, isUnread: true) == "Unread")
        #expect(RootSidebar.sessionAccessibilityValue(isPinned: true, isUnread: true) == "Pinned, Unread")
    }

    @Test(arguments: ["recent", "agent:main:later", "later", "agent:main:archived", "archived"])
    func `iOS sidebar keeps archived and snoozed selections out of active rows`(currentSessionKey: String) {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let sections = RootSidebarModel.sections(
            sessions: [
                Self.sessionEntry(key: "pinned", pinned: true),
                Self.sessionEntry(key: "recent"),
                Self.sessionEntry(key: "agent:main:archived", archived: true, pinned: true),
                Self.sessionEntry(key: "archived-unpinned", archived: true),
                Self.sessionEntry(
                    key: "agent:main:later",
                    snoozedUntil: now.addingTimeInterval(3600).timeIntervalSince1970 * 1000),
                Self.sessionEntry(key: "expired", snoozedUntil: now.timeIntervalSince1970 * 1000),
            ],
            query: "",
            currentSessionKey: currentSessionKey,
            mainSessionKey: "main",
            activeAgentID: "main",
            groups: [],
            now: now)

        let layout = RootSidebar.sessionLayout(sections)

        #expect(layout.pinnedNodes.map(\.session.key) == ["pinned"])
        #expect(layout.sections.map(\.id) == ["recent"])
        #expect(Set(layout.sections.flatMap(\.nodes).map(\.session.key)) == ["recent", "expired"])
    }

    @Test(arguments: [false, true])
    func `sidebar retains a missing selection only while the roster is incomplete`(complete: Bool) {
        let model = RootSidebarModel()
        #expect(!model.isSessionRosterComplete)
        model.applyRoster(.init(
            sessions: [Self.sessionEntry(key: "agent:main:recent")],
            isCached: false,
            isComplete: complete))
        let sections = RootSidebarModel.sections(
            sessions: model.sessions,
            query: "",
            currentSessionKey: "agent:main:removed",
            mainSessionKey: "main",
            activeAgentID: "main",
            groups: [],
            rosterIsComplete: model.isSessionRosterComplete)
        #expect(Set(sections.flatMap(\.nodes).map(\.session.key)) == (complete
                ? ["agent:main:recent"]
                : ["agent:main:recent", "agent:main:removed"]))
    }

    @Test(arguments: [
        ("", "conversation", false, false),
        ("", "agent:main:cron:daily", false, true),
        ("Scheduled", "conversation", false, true),
        ("", "agent:main:cron:daily", true, false),
        ("Scheduled", "conversation", true, false),
    ])
    func `pinned automations stay discoverable through selection and search`(
        query: String, selected: String, archived: Bool, showsAutomation: Bool) throws
    {
        let entries = try JSONDecoder().decode([OpenClawChatSessionEntry].self, from: Data("""
        [
          {"key":"agent:main:cron:daily","label":"Scheduled task","pinned":true,"archived":\(archived)},
          {"key":"conversation"}
        ]
        """.utf8))
        let key = "agent:main:cron:daily"
        for personallyPinned in [false, true] {
            let sections = RootSidebarModel.sections(
                sessions: entries,
                query: query,
                currentSessionKey: selected,
                mainSessionKey: "main",
                activeAgentID: "main",
                groups: [],
                personalPins: IOSSidebarPins(entries: personallyPinned ? ["session:\(key)"] : []))
            let placements = sections.filter { $0.nodes.contains { $0.session.key == key } }.map(\.id)
            if personallyPinned {
                #expect(placements == (archived ? [] : ["pinned"]))
            } else {
                #expect(placements == (showsAutomation ? ["recent"] : []))
            }
        }
    }

    @Test func `session work subtitle mirrors the web repo and branch line`() {
        func entry(repoRoot: String?, branch: String?) -> OpenClawChatSessionEntry {
            Self.sessionEntry(
                key: "agent:main:w1",
                worktree: OpenClawChatSessionWorktree(id: "w1", branch: branch, repoRoot: repoRoot))
        }
        #expect(ChatSessionSidebarModel.workSubtitle(
            for: entry(repoRoot: "/Users/dev/openclaw", branch: "openclaw/fix-thing")) == "openclaw \u{2387} fix-thing")
        #expect(ChatSessionSidebarModel.workSubtitle(
            for: entry(repoRoot: "/Users/dev/openclaw", branch: nil)) == "openclaw")
        #expect(ChatSessionSidebarModel.workSubtitle(for: entry(repoRoot: nil, branch: "main")) == nil)
        #expect(ChatSessionSidebarModel.workSubtitle(for: Self.sessionEntry(key: "plain")) == nil)
    }

    @Test func `sidebar subtitle keeps an unread final observer digest above work metadata`() {
        let digest = OpenClawChatSessionObserverDigest(
            revision: 4,
            updatedAt: 2000,
            headline: "Finished with warnings",
            health: "done")
        let unread = Self.sessionEntry(
            key: "agent:main:work",
            lastReadAt: 1999,
            observerDigest: digest)
        let read = Self.sessionEntry(
            key: "agent:main:work",
            lastReadAt: 2000,
            observerDigest: digest)

        #expect(ChatSessionSidebarModel.subtitle(
            for: unread,
            workSubtitle: "openclaw \u{2387} observer") == "Finished with warnings")
        #expect(ChatSessionSidebarModel.subtitle(
            for: read,
            workSubtitle: "openclaw \u{2387} observer") == "openclaw \u{2387} observer")
    }

    @Test func `sidebar registers event stream before subscription request`() async {
        var order: [String] = []
        let (stream, continuation) = AsyncStream<EventFrame>.makeStream()

        await RootSidebarModel.consumeSubscribedSessionEvents(
            makeStream: {
                order.append("stream")
                return stream
            },
            subscribe: {
                order.append("subscribe")
                continuation.yield(EventFrame(type: "event", event: "tick"))
                continuation.finish()
            },
            onEvent: { frame in
                order.append("event:\(frame.event)")
                return false
            },
            retryDelays: [.zero],
            sleep: { _ in
                throw CancellationError()
            })

        #expect(order == ["stream", "subscribe", "event:tick"])
    }

    @Test func `sidebar retries failed subscribe and resubscribes after stream completion`() async {
        enum TestError: Error { case transient }

        func sessionsChangedEvent(reason: String) -> EventFrame {
            EventFrame(
                type: "event",
                event: "sessions.changed",
                payload: AnyCodable([
                    "sessionKey": AnyCodable("agent:main:work"),
                    "reason": AnyCodable(reason),
                    "updatedAt": AnyCodable(200),
                ]))
        }

        var streamCount = 0
        var subscribeAttempts = 0
        var events: [String] = []

        await RootSidebarModel.consumeSubscribedSessionEvents(
            makeStream: {
                streamCount += 1
                return AsyncStream { continuation in
                    if streamCount == 2 {
                        continuation.yield(sessionsChangedEvent(reason: "patch"))
                    } else if streamCount == 3 {
                        continuation.yield(sessionsChangedEvent(reason: "message"))
                    }
                    continuation.finish()
                }
            },
            subscribe: {
                subscribeAttempts += 1
                if subscribeAttempts == 1 {
                    throw TestError.transient
                }
            },
            onEvent: { frame in
                guard case let .sessionsChanged(change) = OpenClawChatGatewayPayloadCodec.event(from: frame)
                else { return false }
                events.append(change.reason)
                return false
            },
            retryDelays: [.zero],
            sleep: { _ in
                if subscribeAttempts >= 3 {
                    throw CancellationError()
                }
            })

        #expect(streamCount == 3)
        #expect(subscribeAttempts == 3)
        #expect(events == ["patch", "message"])
    }

    @Test func `sidebar replays actual observer visibility after each reconnect`() async {
        var isVisible = true
        var subscribeAttempts = 0
        var declarations: [Bool] = []

        await RootSidebarModel.consumeSubscribedSessionEvents(
            makeStream: {
                AsyncStream { continuation in
                    continuation.finish()
                }
            },
            subscribe: {
                subscribeAttempts += 1
            },
            onEvent: { _ in false },
            observerVisibility: { isVisible },
            declareObserverVisibility: { visible in
                declarations.append(visible)
            },
            retryDelays: [.zero],
            sleep: { _ in
                guard subscribeAttempts < 3 else {
                    throw CancellationError()
                }
                isVisible = false
            })

        #expect(subscribeAttempts == 3)
        #expect(declarations == [true, false, false])
    }

    @Test func `sidebar observer identity restarts for foreground and background transitions`() {
        let foreground = RootTabs.SessionObserverTaskIdentity(
            sidebarRefreshID: "gateway:main",
            isSceneActive: true,
            isSidebarVisible: true)
        let background = RootTabs.SessionObserverTaskIdentity(
            sidebarRefreshID: "gateway:main",
            isSceneActive: false,
            isSidebarVisible: true)
        let foregroundAgain = RootTabs.SessionObserverTaskIdentity(
            sidebarRefreshID: "gateway:main",
            isSceneActive: true,
            isSidebarVisible: true)
        let hidden = RootTabs.SessionObserverTaskIdentity(
            sidebarRefreshID: "gateway:main",
            isSceneActive: true,
            isSidebarVisible: false)

        #expect(foreground != background)
        #expect(background != foregroundAgain)
        #expect(foreground == foregroundAgain)
        #expect(foreground != hidden)
        #expect(foreground.isObserverVisible)
        #expect(!background.isObserverVisible)
        #expect(foregroundAgain.isObserverVisible)
        #expect(!hidden.isObserverVisible)
    }

    @Test func `pinned pages storage round trips and preserves pin order`() {
        #expect(RootTabs.defaultPinnedSidebarPages == [.sessions, .cron, .usage])
        #expect(RootTabs.pinnedSidebarPages(from: "") == RootTabs.defaultPinnedSidebarPages)
        #expect(RootTabs.pinnedSidebarPages(from: "none").isEmpty)
        #expect(RootTabs.pinnedSidebarPagesStorage([]) == "none")

        // Storage order is the user's pin order (web parity).
        let parsed = RootTabs.pinnedSidebarPages(from: "usage,dreaming,overview,docs,agents")
        #expect(parsed == [.usage])

        let storage = RootTabs.pinnedSidebarPagesStorage([.sessions, .activity, .usage])
        #expect(RootTabs.pinnedSidebarPages(from: storage) == [.sessions, .activity, .usage])

        // Duplicates collapse to first occurrence.
        #expect(RootTabs.pinnedSidebarPages(from: "usage,usage,sessions") == [.usage, .sessions])

        // Unknown raw values are dropped; chat is never pinnable.
        #expect(RootTabs.pinnedSidebarPages(from: "chat,bogus").isEmpty)
        #expect(!RootTabs.pinnedSidebarPages(from: "chat,overview").contains(.chat))
        #expect(!RootTabs.pinnableSidebarPages.contains(.chat))
    }

    @Test func `side rail shows only the pages that fit below the bar's buttons`() {
        func rail(
            menuButtonTop: CGFloat?,
            contentBottom: CGFloat = 644,
            offersShare: Bool) -> (slots: Int, pages: [RootTabs.SidebarDestination], foldsActions: Bool)
        {
            let room = RootSideRail.room(
                menuButtonTop: menuButtonTop,
                contentBottom: contentBottom,
                offersShare: offersShare)
            let pages = RootSideRail.pages(pinned: [.sessions, .cron, .usage], slots: room.slots)
            return (room.slots, pages, room.foldsActions)
        }

        // Search takes the slot after the last page.
        #expect(rail(menuButtonTop: 179, offersShare: false) == (4, [.chat, .sessions, .cron], false))
        #expect(rail(menuButtonTop: 179, offersShare: true) == (3, [.chat, .sessions], false))
        // A Live Activity pushes the menu button down; the chat's buttons fold before navigation leaves.
        #expect(rail(menuButtonTop: 269, offersShare: false) == (2, [.chat], false))
        #expect(rail(menuButtonTop: 269, offersShare: true) == (2, [.chat], true))
        // A single slot belongs to Search.
        #expect(rail(menuButtonTop: 300, offersShare: true) == (1, [], true))
        // The keyboard leaves room only for the menu button, New Chat and the chat menu.
        #expect(rail(menuButtonTop: 179, contentBottom: 368, offersShare: true) == (0, [], true))
        #expect(rail(menuButtonTop: nil, offersShare: true) == (0, [], false))
    }

    @Test func `drawer content follows reveal and dismiss drag`() {
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: false,
            dragOffset: 0,
            reduceMotion: false) == 0)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: true,
            dragOffset: 0,
            reduceMotion: false) == 340)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: true,
            dragOffset: -120,
            reduceMotion: false) == 220)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: true,
            dragOffset: -400,
            reduceMotion: false) == 0)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: true,
            dragOffset: 40,
            reduceMotion: true) == 0)

        // Closed + positive drag = interactive edge-open follow, clamped to width.
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: false,
            dragOffset: 120,
            reduceMotion: false) == 120)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: false,
            dragOffset: 500,
            reduceMotion: false) == 340)
        #expect(RootTabs.sidebarContentOffset(
            sidebarWidth: 340,
            isVisible: false,
            dragOffset: 120,
            reduceMotion: true) == 0)
    }

    @Test func `narrow landscape keeps drawer sidebar`() {
        let mode = RootTabs.sidebarLayoutMode(
            containerSize: CGSize(width: 744, height: 600),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular)

        #expect(mode == .drawer)
        #expect(!RootTabs.sidebarVisibility(layoutMode: mode, splitPreference: nil))
    }

    @Test func `i pad split prefers integrated visible sidebar`() {
        #expect(RootTabs.sidebarVisibility(layoutMode: .split, splitPreference: nil))
        #expect(!RootTabs.sidebarVisibility(layoutMode: .drawer, splitPreference: nil))
    }

    @Test func `destination header control hides only a visible split sidebar`() {
        // A drawer opening must not change the destination toolbar, so its control stays Show.
        #expect(!RootTabs.sidebarHeaderControlHidesSidebar(isSidebarVisible: false, layoutMode: .drawer))
        #expect(!RootTabs.sidebarHeaderControlHidesSidebar(isSidebarVisible: true, layoutMode: .drawer))
        #expect(!RootTabs.sidebarHeaderControlHidesSidebar(isSidebarVisible: false, layoutMode: .split))
        #expect(RootTabs.sidebarHeaderControlHidesSidebar(isSidebarVisible: true, layoutMode: .split))
    }

    private static func sessionEntry(
        key: String,
        archived: Bool? = nil,
        snoozedUntil: Double? = nil,
        pinned: Bool? = nil,
        totalTokens: Int? = nil,
        totalTokensFresh: Bool? = nil,
        contextTokens: Int? = nil,
        lastReadAt: Double? = nil,
        observerDigest: OpenClawChatSessionObserverDigest? = nil,
        worktree: OpenClawChatSessionWorktree? = nil) -> OpenClawChatSessionEntry
    {
        OpenClawChatSessionEntry(
            key: key,
            kind: nil,
            displayName: nil,
            surface: nil,
            subject: nil,
            room: nil,
            space: nil,
            updatedAt: nil,
            sessionId: nil,
            systemSent: nil,
            abortedLastRun: nil,
            thinkingLevel: nil,
            verboseLevel: nil,
            inputTokens: nil,
            outputTokens: nil,
            totalTokens: totalTokens,
            totalTokensFresh: totalTokensFresh,
            modelProvider: nil,
            model: nil,
            contextTokens: contextTokens,
            pinned: pinned,
            archived: archived,
            snoozedUntil: snoozedUntil,
            observerDigest: observerDigest,
            lastReadAt: lastReadAt,
            worktree: worktree)
    }

    private static func cronJob(enabled: Bool, status: String) -> CronJob {
        CronJob(
            id: "sidebar-test",
            name: "Sidebar test",
            enabled: enabled,
            createdatms: 1,
            updatedatms: 1,
            schedule: AnyCodable(["kind": AnyCodable("every")]),
            sessiontarget: AnyCodable("isolated"),
            wakemode: AnyCodable("now"),
            payload: AnyCodable(["kind": AnyCodable("agentTurn")]),
            state: [:],
            lastrunstatus: AnyCodable(status))
    }
}
