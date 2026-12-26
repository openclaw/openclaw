import Foundation
import Testing
@testable import OpenClaw

/// Option ids and kinds mirror what `openclaw.setup.detect` derives from the bundled
/// openai, anthropic, and google manifests (main at 7ff0d902b94).
struct OnboardingAIPickerTests {
    private typealias Model = OnboardingAISetupModel

    private static let authOptions = """
    [
      {"id":"openai-device-code","brandId":"openai","label":"Codex login (device code)",
       "kind":"device-code","featured":true},
      {"id":"anthropic-cli","brandId":"anthropic","label":"Anthropic Claude CLI","kind":"install","featured":true},
      {"id":"openai","brandId":"openai","label":"Codex login (browser)","kind":"oauth","featured":false},
      {"id":"openai-token-sharing","brandId":"openai","label":"Sign in with ChatGPT","kind":"oauth","featured":false},
      {"id":"xai-device-code","brandId":"xai","label":"xAI device code","kind":"device-code","featured":false}
    ]
    """

    private static let manualProviders = """
    [
      {"id":"openai-api-key","brandId":"openai","label":"OpenAI API Key"},
      {"id":"gemini-api-key","brandId":"google","label":"Google AI Studio API key"}
    ]
    """

    private static func decode<T: Decodable>(_ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    @Test func `found logins are tagged and only tested when picked`() throws {
        let candidates: [Model.Candidate] = try Self.decode("""
        [
          {"kind":"claude-cli","label":"Claude Code","detail":"installed","modelRef":"claude-cli/claude-sonnet"},
          {"kind":"ollama-auto","brandId":"ollama","label":"Ollama",
           "detail":"available locally","modelRef":"ollama/llama3.2"},
          {"kind":"saved:openrouter","brandId":"openrouter","label":"Saved OpenRouter sign-in",
           "detail":"saved","modelRef":"openrouter/auto"}
        ]
        """)
        let picker = try OnboardingAIPicker(
            candidates: candidates,
            authOptions: Self.decode(Self.authOptions),
            manualProviders: Self.decode(Self.manualProviders),
            prepareOptions: [])

        #expect(picker.rows.map(\.id) == [.found("saved:openrouter"), .chatGPT, .claude, .gemini, .apiKey, .localModel])
        let rows = Dictionary(uniqueKeysWithValues: picker.rows.map { ($0.id, $0) })
        // A browser sign-in beats the featured device code on this Mac.
        guard case let .signIn(chatGPT) = rows[.chatGPT]?.action else {
            Issue.record("ChatGPT row has no sign-in")
            return
        }
        #expect(chatGPT.id == "openai")
        #expect(rows[.chatGPT]?.detected == false)
        #expect(rows[.claude]?.action == .candidate("claude-cli"))
        #expect(rows[.claude]?.detected == true)
        // No Google sign-in exists for setup, so Gemini opens its key.
        #expect(rows[.gemini]?.action == .apiKey("gemini-api-key"))
        #expect(rows[.localModel]?.detected == true)
        #expect(picker.localCandidates.map(\.kind) == ["ollama-auto"])
        // Options no row uses stay reachable behind More providers.
        #expect(picker.moreAuthOptions.map(\.id) == [
            "openai-device-code",
            "anthropic-cli",
            "openai-token-sharing",
            "xai-device-code",
        ])
    }

    @Test func `detected Llama stays directly selectable alongside other local models`() throws {
        let candidates: [Model.Candidate] = try Self.decode("""
        [
          {"kind":"ollama-auto","label":"Ollama","detail":"local","modelRef":"ollama/model"},
          {"kind":"provider-auto:llama-app","label":"Llama","detail":"local",
           "modelRef":"llama-app/ggml-org/gemma-4-E4B-it-GGUF:Q8_0"}
        ]
        """)
        let options: [Model.AuthOption] = try Self.decode("""
        [
          {"id":"llama-cpp-existing-server","brandId":"llama-cpp","label":"Existing llama-server","kind":"custom","featured":false},
          {"id":"llama-app","label":"Llama","kind":"install","featured":false}
        ]
        """)
        let installs: [Model.RecommendedInstall] = try Self.decode("""
        [
          {"id":"lmstudio","label":"LM Studio","hint":"","website":"https://lmstudio.ai/download","icon":""},
          {"id":"llama","brandId":"llama-app","label":"Llama","hint":"","website":"https://llama.app/","icon":""}
        ]
        """)
        let picker = OnboardingAIPicker(
            candidates: candidates, authOptions: options, manualProviders: [], prepareOptions: [],
            recommendedInstalls: installs)

        #expect(picker.hasDirectLlama)
        #expect(picker.rows.map(\.id) == [.found("provider-auto:llama-app"), .localModel])
        #expect(picker.rows.first?.action == .candidate("provider-auto:llama-app"))
        #expect(picker.rows.first?.detected == true)
        #expect(picker.localCandidates.map(\.kind) == ["ollama-auto"])
        #expect(picker.localAuthOptions.map(\.id) == ["llama-app", "llama-cpp-existing-server"])
        #expect(picker.moreAuthOptions.isEmpty)
        #expect(picker.localInstalls.map(\.id) == ["lmstudio"])
        #expect(picker.otherInstalls.isEmpty)
    }

    @Test func `detected Llama alone keeps its direct action without a fallback download`() throws {
        let candidates: [Model.Candidate] = try Self.decode("""
        [{"kind":"provider-auto:llama-app","label":"Llama","detail":"local",
          "modelRef":"llama-app/ggml-org/gemma-4-E4B-it-GGUF:Q8_0"}]
        """)
        let prepareOptions: [Model.PrepareOption] = try Self.decode("""
        [{"id":"llama-app","label":"Llama","website":"https://llama.app/"}]
        """)
        let picker = OnboardingAIPicker(
            candidates: candidates, authOptions: [], manualProviders: [], prepareOptions: prepareOptions)

        #expect(picker.rows.first?.action == .candidate("provider-auto:llama-app"))
        #expect(picker.localCandidates.isEmpty)
        #expect(picker.localInstalls.isEmpty)
    }

    @Test func `local downloads sit on the local model card until the app has a model`() throws {
        let installs: [Model.RecommendedInstall] = try Self.decode("""
        [
          {"id":"ollama","brandId":"ollama","label":"Ollama","hint":"Run open models locally","website":"https://ollama.com/download","icon":"https://cdn.simpleicons.org/ollama"},
          {"id":"lmstudio","label":"LM Studio","hint":"Local model desktop app","website":"https://lmstudio.ai/download","icon":"https://cdn.simpleicons.org/lmstudio"},
          {"id":"claude-code","brandId":"claude","label":"Claude Code","hint":"Anthropic's coding agent CLI",
           "website":"https://code.claude.com/docs/en/quickstart","icon":"https://cdn.simpleicons.org/claudecode"}
        ]
        """)
        let fresh = OnboardingAIPicker(
            candidates: [],
            authOptions: [],
            manualProviders: [],
            prepareOptions: [],
            recommendedInstalls: installs)
        #expect(fresh.rows.map(\.id) == [.localModel])
        #expect(fresh.localInstalls.map(\.id) == ["ollama", "lmstudio"])
        #expect(fresh.otherInstalls.map(\.id) == ["claude-code"])

        let ollamaModel: [Model.Candidate] = try Self.decode("""
        [{"kind":"ollama-auto","label":"Ollama","detail":"available locally","modelRef":"ollama/llama3.2"}]
        """)
        let found = OnboardingAIPicker(
            candidates: ollamaModel,
            authOptions: [],
            manualProviders: [],
            prepareOptions: [],
            recommendedInstalls: installs)
        #expect(found.localInstalls.map(\.id) == ["lmstudio"])
    }

    @Test func `detected CLI tools hide only their own catalog downloads`() throws {
        let installs: [Model.RecommendedInstall] = try Self.decode("""
        [
          {"id":"claude-code","brandId":"claude","label":"Claude Code","hint":"",
           "website":"https://code.claude.com/docs/en/quickstart","icon":""},
          {"id":"codex-cli","brandId":"openai","label":"Codex CLI","hint":"",
           "website":"https://developers.openai.com/codex/cli/","icon":""}
        ]
        """)
        let candidates: [Model.Candidate] = try Self.decode("""
        [
          {"kind":"claude-cli","brandId":"claude","label":"Claude Code","detail":"installed","modelRef":"claude-cli/sonnet"},
          {"kind":"codex-cli","brandId":"openai","label":"Codex","detail":"installed","modelRef":"openai/default"},
          {"kind":"existing-model","brandId":"openai","label":"Current model","detail":"saved","modelRef":"openai/default"}
        ]
        """)
        func downloads(for candidate: Model.Candidate) -> [String] {
            OnboardingAIPicker(
                candidates: [candidate], authOptions: [], manualProviders: [], prepareOptions: [],
                recommendedInstalls: installs).otherInstalls.map(\.id)
        }
        #expect(downloads(for: candidates[0]) == ["codex-cli"])
        #expect(downloads(for: candidates[1]) == ["claude-code"])
        #expect(downloads(for: candidates[2]) == ["claude-code", "codex-cli"])
    }

    @Test func `setup choices alone are not detections and distinguish connecting from downloading`() throws {
        let prepareOptions: [Model.PrepareOption] = try Self.decode("""
        [
          {"id":"ollama","brandId":"ollama","label":"Ollama","website":"https://ollama.com/download"},
          {"id":"llama-cpp","label":"Managed local server"},
          {"id":"llama-app","label":"Llama","website":"https://llama.app/",
           "hint":"Connect to Llama (llama.app)","actionLabel":"Connect Llama"}
        ]
        """)
        let picker = OnboardingAIPicker(
            candidates: [],
            authOptions: [],
            manualProviders: [],
            prepareOptions: prepareOptions,
            recommendedInstalls: [])

        #expect(picker.localPrepareOptions.map(\.id) == ["llama-app", "ollama", "llama-cpp"])
        #expect(picker.localPrepareOptions.first?.actionLabel == "Connect Llama")
        #expect(picker.localPrepareOptions.first?.hint == "Connect to Llama (llama.app)")
        #expect(picker.hasLocalSetup)
        #expect(!picker.hasMoreSetup)
        let links = picker.localInstalls.compactMap(OnboardingAppDownload.init)
        #expect(links.map(\.title) == ["Llama", "Ollama"].map { String(format: String(localized: "Download %@"), $0) })
        #expect(links.map(\.host) == ["llama.app", "ollama.com"])
        #expect(picker.localInstalls.map(\.website) == ["https://llama.app/", "https://ollama.com/download"])

        let combined = OnboardingAIPicker(
            candidates: [], authOptions: [], manualProviders: [], prepareOptions: prepareOptions,
            recommendedInstalls: picker.localInstalls + picker.localInstalls)
        #expect(combined.localInstalls.map(\.id) == ["llama-app", "ollama"])
    }

    @Test func `downloads alone do not create setup headings or expose invalid websites`() throws {
        let installs: [Model.RecommendedInstall] = try Self.decode("""
        [
          {"id":"lmstudio","label":"LM Studio","hint":"","website":"https://lmstudio.ai/download","icon":""},
          {"id":"ollama","label":"Ollama","hint":"","website":"http://localhost/","icon":""},
          {"id":"codex-cli","label":"Codex","hint":"","website":"not a URL","icon":""}
        ]
        """)
        let picker = OnboardingAIPicker(
            candidates: [], authOptions: [], manualProviders: [], prepareOptions: [], recommendedInstalls: installs)
        #expect(!picker.hasLocalSetup)
        #expect(!picker.hasMoreSetup)
        #expect(picker.localInstalls.compactMap(OnboardingAppDownload.init).map(\.id) == ["lmstudio"])
        #expect(picker.otherInstalls.compactMap(OnboardingAppDownload.init).isEmpty)
    }

    @Test func `running apps without eligible models keep setup but never get download links`() throws {
        let idle: [Model.UnavailableCandidate] = try Self.decode("""
        [
          {"id":"llama-app","label":"Llama","detail":"running","reason":"No eligible model"},
          {"id":"studio-choice","brandId":"lmstudio","label":"LM Studio","detail":"running","reason":"No eligible model"},
          {"id":"ollama","brandId":"ollama","label":"Ollama","detail":"running","reason":"No eligible model"}
        ]
        """)
        let options: [Model.PrepareOption] = try Self.decode("""
        [
          {"id":"ollama","label":"Ollama","website":"https://ollama.com/download"},
          {"id":"lmstudio","label":"LM Studio","website":"https://lmstudio.ai/download"},
          {"id":"llama-app","label":"Llama","website":"https://llama.app/"}
        ]
        """)
        let fresh = OnboardingAIPicker(candidates: [], authOptions: [], manualProviders: [], prepareOptions: options)
        #expect(fresh.localInstalls.map(\.id) == ["llama-app", "ollama", "lmstudio"])

        let picker = OnboardingAIPicker(
            candidates: [], unavailableCandidates: idle, authOptions: [], manualProviders: [],
            prepareOptions: options, recommendedInstalls: fresh.localInstalls)
        #expect(picker.rows.map(\.id) == [.localModel])
        #expect(picker.rows.first?.detected == false)
        #expect(!picker.hasDirectLlama)
        #expect(picker.detectedPrepareOptions.map(\.id) == ["llama-app", "ollama", "lmstudio"])
        #expect(picker.unavailableWithoutSetup.isEmpty)
        #expect(picker.hasLocalSetup)
        #expect(picker.hasMoreSetup)
        #expect(picker.localInstalls.isEmpty)
        #expect(picker.otherInstalls.isEmpty)
    }

    @Test func `only providers with a matching setup action replace the unavailable notice`() throws {
        let idle: [Model.UnavailableCandidate] = try Self.decode("""
        [
          {"id":"llama-app","label":"Llama","detail":"running","reason":"No eligible model"},
          {"id":"studio","brandId":"lmstudio","label":"LM Studio","detail":"running","reason":"No eligible model"},
          {"id":"pi-cli","label":"Pi CLI","detail":"installed","reason":"Not a setup route"}
        ]
        """)
        let options: [Model.PrepareOption] = try Self.decode("""
        [
          {"id":"ollama","label":"Ollama","website":"https://ollama.com/download"},
          {"id":"llama-app","label":"Llama","website":"https://llama.app/","actionLabel":"Connect Llama"}
        ]
        """)
        let auth: [Model.AuthOption] = try Self.decode("""
        [{"id":"studio-auth","brandId":"lmstudio","label":"LM Studio","kind":"custom","featured":false}]
        """)
        let installs: [Model.RecommendedInstall] = try Self.decode("""
        [{"id":"pi-cli","label":"Pi CLI","hint":"Install","website":"https://example.com/","icon":""}]
        """)
        let picker = OnboardingAIPicker(
            candidates: [], unavailableCandidates: idle, authOptions: auth,
            manualProviders: [], prepareOptions: options, recommendedInstalls: installs)

        #expect(picker.detectedPrepareOptions.map(\.id) == ["llama-app"])
        #expect(picker.detectedAuthOptions.map(\.id) == ["studio-auth"])
        #expect(picker.localAuthOptions.isEmpty)
        #expect(picker.unavailableWithoutSetup.map(\.id) == ["pi-cli"])
        #expect(picker.otherInstalls.isEmpty)
        #expect(picker.hasLocalSetup)
        #expect(picker.hasMoreSetup)
        #expect(picker.localPrepareOptions.map(\.id) == ["ollama"])
        #expect(picker.localInstalls.map(\.id) == ["ollama"])
    }

    @Test func `late discovery keeps the selected Gemini key form available`() throws {
        let providers: [Model.ManualProvider] = try Self.decode(Self.manualProviders)
        let early = OnboardingAIPicker(candidates: [], authOptions: [], manualProviders: providers, prepareOptions: [])
        let selection = try #require(early.rows.first { $0.id == .gemini })
        let candidates: [Model.Candidate] = try Self.decode("""
        [{"kind":"gemini-cli","label":"Gemini CLI","detail":"installed","modelRef":"gemini-cli/gemini-3-pro"}]
        """)
        let settled = OnboardingAIPicker(
            candidates: candidates, authOptions: [], manualProviders: providers, prepareOptions: [])

        #expect(settled.row(for: selection, manualProviders: providers)?.action == .apiKey("gemini-api-key"))
        #expect(settled.row(for: selection, manualProviders: [])?.action == .candidate("gemini-cli"))
    }
}
