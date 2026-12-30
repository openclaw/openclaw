import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct SessionDashboardScreenTests {
    @Test func `session roster distinguishes a dashboard from the preferred face`() throws {
        let chat = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"agent:main:notes","hasBoard":true,"boardFace":"chat"}"#.utf8))
        let empty = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"agent:main:notes","hasBoard":false,"boardFace":"dashboard","agentId":"main"}"#.utf8))
        #expect(chat.hasBoard == true)
        #expect(empty.hasBoard == false)
        #expect(empty.boardFace == "dashboard")
        #expect(empty.agentId == "main")
        #expect(chat.offersDashboardShortcut)
        #expect(!empty.offersDashboardShortcut)
    }

    @Test func `legacy sessions retain only the dashboard shortcut they already offered`() throws {
        let dashboard = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"agent:main:notes","boardFace":"dashboard"}"#.utf8))
        let chat = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"agent:main:notes","boardFace":"chat"}"#.utf8))
        #expect(dashboard.hasBoard == nil)
        #expect(dashboard.offersDashboardShortcut)
        #expect(!chat.offersDashboardShortcut)
    }

    @Test func `dashboard URL opens the exact session in the shell-free focus document`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.example.com:8443/tenant%2Fblue?old=true#fragment")),
            stableID: "manual|gateway.example.com|8443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))

        let url = SessionDashboardScreen.dashboardURL(
            config: config,
            sessionKey: "agent:main:phone & qa?x=1")

        #expect(
            url?.absoluteString ==
                "https://gateway.example.com:8443/tenant%2Fblue/focus/dashboard/main/~key/phone%20%26%20qa%3Fx%3D1")
        #expect(url?.absoluteString.contains("secret-token") == false)
    }

    @Test func `dashboard URL preserves literal session path segments`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.example.com")),
            stableID: "manual|gateway.example.com|443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))

        let url = SessionDashboardScreen.dashboardURL(
            config: config,
            sessionKey: "agent:main:dashboard:release.js:.:..:~key")

        #expect(
            url?.absoluteString ==
                "https://gateway.example.com/focus/dashboard/main/~key/dashboard/release%2Ejs/~dot/~dotdot/~~key")
    }

    @Test func `dashboard auth marks its document as using native navigation chrome`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.example.com")),
            stableID: "manual|gateway.example.com|443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))
        let url = try #require(SessionDashboardScreen.dashboardURL(
            config: config,
            sessionKey: "agent:main:dashboard:cleanup"))

        let script = AuthenticatedControlUI.authUserScript(
            config: config,
            pageURL: url,
            legacyCredentials: nil,
            usesNativeNavigationChrome: true)

        #expect(script?.contains("__OPENCLAW_NATIVE_WEB_CHROME__") == true)
    }

    @Test @MainActor func `tailscale sign-in keeps the shared token and password out of the dashboard`() throws {
        var config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.tail1.ts.net")),
            stableID: "manual|gateway.tail1.ts.net|443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: "secret-password",
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))
        let url = try #require(SessionDashboardScreen.dashboardURL(config: config, sessionKey: "agent:main:main"))
        let sharedScript = AuthenticatedControlUI.authUserScript(
            config: config, pageURL: url, storedOperatorToken: nil)
        #expect(sharedScript?.contains("secret-token") == true)

        config.personalTailscaleAuthentication = true
        let personalScript = AuthenticatedControlUI.authUserScript(
            config: config, pageURL: url, storedOperatorToken: nil)
        #expect(personalScript == nil)
        #expect(config.operatorCredentials == GatewayNodeSessionCredentials())
    }

    @Test func `dashboard URL routes main and global aliases through their roster agent`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.example.com/openclaw")),
            stableID: "manual|gateway.example.com|443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))

        for key in ["global", "main"] {
            let url = SessionDashboardScreen.dashboardURL(
                config: config,
                sessionKey: key,
                agentId: "work")

            #expect(url?.absoluteString == "https://gateway.example.com/openclaw/focus/dashboard/work")
        }
    }

    @Test func `dashboard URL mounts under the advertised Control UI base path unless the URL has one`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "ws://gateway.example.com:18789")),
            stableID: "manual|gateway.example.com|18789",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"),
            controlUiBasePath: "/gateway")

        #expect(
            SessionDashboardScreen.dashboardURL(config: config, sessionKey: "agent:main:main")?.absoluteString ==
                "http://gateway.example.com:18789/gateway/focus/dashboard/main/~key/main")

        let pathConfig = try GatewayConnectConfig(
            url: #require(URL(string: "ws://gateway.example.com:18789/openclaw")),
            stableID: config.stableID,
            tls: nil,
            token: config.token,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: config.nodeOptions,
            controlUiBasePath: "/gateway")
        #expect(
            SessionDashboardScreen.dashboardURL(config: pathConfig, sessionKey: "agent:main:main")?.absoluteString ==
                "http://gateway.example.com:18789/openclaw/focus/dashboard/main/~key/main")
    }

    @Test func `dashboard URL rejects an unscoped session key without a roster agent`() throws {
        let config = try GatewayConnectConfig(
            url: #require(URL(string: "wss://gateway.example.com")),
            stableID: "manual|gateway.example.com|443",
            tls: nil,
            token: "secret-token",
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))

        #expect(SessionDashboardScreen.dashboardURL(config: config, sessionKey: "main") == nil)
    }
}
