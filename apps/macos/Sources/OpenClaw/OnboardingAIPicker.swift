import Foundation

/// Groups the Gateway's detected access and setup options into the first-run picker rows.
/// Presentation only: the Gateway still owns detection, sign-in, activation, and verification.
struct OnboardingAIPicker {
    typealias Model = OnboardingAISetupModel

    enum RowID: Hashable {
        case chatGPT
        case claude
        case gemini
        case apiKey
        case localModel
        /// Access the Gateway found that none of the rows above owns, such as a saved sign-in.
        case found(String)
    }

    enum Action: Equatable {
        /// Test access the Gateway already found. Nothing is tested until the user picks it.
        case candidate(String)
        case signIn(Model.AuthOption)
        /// Open the key form, preselecting this manual provider when set.
        case apiKey(String?)
        case localModel
    }

    struct Row: Identifiable {
        let id: RowID
        let action: Action
        let detected: Bool
        var candidate: Model.Candidate?
    }

    let rows: [Row]
    let localCandidates: [Model.Candidate]
    let hasDirectLlama: Bool
    let detectedPrepareOptions: [Model.PrepareOption]
    let detectedAuthOptions: [Model.AuthOption]
    let unavailableWithoutSetup: [Model.UnavailableCandidate]
    let localPrepareOptions: [Model.PrepareOption]
    let localAuthOptions: [Model.AuthOption]
    /// Sign-in options no row owns, behind More providers.
    let moreAuthOptions: [Model.AuthOption]
    /// Downloads for local model apps the Gateway has not detected, beside Refresh apps.
    let localInstalls: [Model.RecommendedInstall]
    let otherInstalls: [Model.RecommendedInstall]

    private var hasDetectedSetup: Bool {
        !self.detectedPrepareOptions.isEmpty || !self.detectedAuthOptions.isEmpty
    }

    var hasLocalSetup: Bool {
        self.hasDetectedSetup || !self.localPrepareOptions.isEmpty || !self.localAuthOptions.isEmpty
    }

    var hasMoreSetup: Bool {
        self.hasDetectedSetup || !self.moreAuthOptions.isEmpty
    }

    /// The usual rows, shown before the Gateway answers so the page never starts empty.
    static let placeholderRows: [RowID] = [.chatGPT, .claude, .gemini, .apiKey, .localModel]

    init(
        candidates: [Model.Candidate],
        unavailableCandidates: [Model.UnavailableCandidate] = [],
        authOptions: [Model.AuthOption],
        manualProviders: [Model.ManualProvider],
        prepareOptions: [Model.PrepareOption],
        recommendedInstalls: [Model.RecommendedInstall] = [])
    {
        let usable = candidates.filter { $0.credentials != false }
        let detectedLocal = usable.filter { Self.isLocalModelRef($0.modelRef) }
        // Leave Llama unclaimed so its detected model stays directly selectable on the first screen.
        let local = detectedLocal.filter { Self.modelProvider($0.modelRef) != "llama-app" }
        let localOptions = authOptions.filter { Self.isLocalProvider($0.brandId ?? $0.id) }
        var claimed = Set(local.map(\.kind))
        var usedOptions = Set(localOptions.map(\.id))
        var rows: [Row] = []

        func accountRow(_ id: RowID, candidateKind: String, brand: String, allowsInstall: Bool) -> Row? {
            if let candidate = usable.first(where: { $0.kind == candidateKind }) {
                claimed.insert(candidate.kind)
                return Row(id: id, action: .candidate(candidate.kind), detected: true, candidate: candidate)
            }
            let kinds = allowsInstall ? ["oauth", "device-code", "install"] : ["oauth", "device-code"]
            // Gateway order already ranks options; a browser sign-in beats a device code on this Mac.
            let options = authOptions.filter { $0.brandId == brand && kinds.contains($0.kind) }
            guard let option = options.first(where: { $0.kind == "oauth" }) ?? options.first else { return nil }
            usedOptions.insert(option.id)
            return Row(id: id, action: .signIn(option), detected: false)
        }

        if let row = accountRow(.chatGPT, candidateKind: "codex-cli", brand: "openai", allowsInstall: false) {
            rows.append(row)
        }
        if let row = accountRow(.claude, candidateKind: "claude-cli", brand: "anthropic", allowsInstall: true) {
            rows.append(row)
        }
        // Google sign-in is not a Gateway setup option today; the Gemini row falls back to its key.
        if let row = accountRow(.gemini, candidateKind: "gemini-cli", brand: "google", allowsInstall: false) {
            rows.append(row)
        } else if let key = manualProviders.first(where: { $0.brandId == "google" }) {
            rows.append(Row(id: .gemini, action: .apiKey(key.id), detected: false))
        }
        if !manualProviders.isEmpty {
            rows.append(Row(id: .apiKey, action: .apiKey(nil), detected: false))
        }
        // A running app can be detected even when it has no eligible model to select.
        var coveredProviders = Set(candidates.map { Self.modelProvider($0.modelRef) })
        let idle = Set(unavailableCandidates.map { ($0.brandId ?? $0.id).lowercased() })
        coveredProviders.formUnion(idle)
        var localInstalls = recommendedInstalls.filter {
            let id = ($0.brandId ?? $0.id).lowercased()
            return Self.isLocalProvider(id) && coveredProviders.insert(id).inserted
        }
        // A setup choice can advertise a website even when the install catalog omits the app.
        for option in prepareOptions {
            let provider = (option.brandId ?? option.id).lowercased()
            guard ["llama-app", "lmstudio", "ollama"].contains(provider),
                  let website = option.website,
                  coveredProviders.insert(provider).inserted
            else { continue }
            localInstalls.append(Model.RecommendedInstall(
                id: option.id,
                label: option.label,
                hint: option.hint ?? "",
                website: website,
                icon: option.icon ?? "",
                brandId: option.brandId))
        }
        if !local.isEmpty || !localOptions.isEmpty || !prepareOptions.isEmpty || !localInstalls.isEmpty {
            rows.append(Row(id: .localModel, action: .localModel, detected: !local.isEmpty))
        }
        let found = usable.filter { !claimed.contains($0.kind) }.map {
            Row(id: .found($0.kind), action: .candidate($0.kind), detected: true, candidate: $0)
        }
        self.rows = found + rows
        self.localCandidates = local
        self.hasDirectLlama = detectedLocal.contains { Self.modelProvider($0.modelRef) == "llama-app" }
        let prepare = Self.llamaFirst(prepareOptions) { $0.brandId ?? $0.id }
        let auth = Self.llamaFirst(localOptions) { $0.brandId ?? $0.id }
        self.detectedPrepareOptions = prepare.filter { idle.contains(($0.brandId ?? $0.id).lowercased()) }
        self.detectedAuthOptions = auth.filter { idle.contains(($0.brandId ?? $0.id).lowercased()) }
        self.localPrepareOptions = prepare.filter { !idle.contains(($0.brandId ?? $0.id).lowercased()) }
        self.localAuthOptions = auth.filter { !idle.contains(($0.brandId ?? $0.id).lowercased()) }
        let configurable = Set(prepareOptions.map { ($0.brandId ?? $0.id).lowercased() })
            .union(authOptions.map { ($0.brandId ?? $0.id).lowercased() })
        self.unavailableWithoutSetup = unavailableCandidates.filter {
            !configurable.contains(($0.brandId ?? $0.id).lowercased())
        }
        self.moreAuthOptions = authOptions.filter { !usedOptions.contains($0.id) }
        self.localInstalls = Self.llamaFirst(localInstalls) { $0.brandId ?? $0.id }
        // The detector calls Claude Code claude-cli; the download catalog calls it claude-code.
        let detectedToolIDs = Set(candidates.map { $0.kind == "claude-cli" ? "claude-code" : $0.kind })
        self.otherInstalls = recommendedInstalls.filter { install in
            let id = (install.brandId ?? install.id).lowercased()
            return !Self.isLocalProvider(id) && !idle.contains(id) && !detectedToolIDs.contains(install.id)
        }
    }

    func row(for selection: Row, manualProviders: [Model.ManualProvider]) -> Row? {
        // Keep the selected key form open while its provider is in the current catalog.
        if case let .apiKey(providerID?) = selection.action,
           manualProviders.contains(where: { $0.id == providerID })
        {
            return selection
        }
        return self.rows.first { $0.id == selection.id }
    }

    private static func llamaFirst<T>(_ choices: [T], provider: (T) -> String) -> [T] {
        choices.sorted { provider($0).lowercased() == "llama-app" && provider($1).lowercased() != "llama-app" }
    }

    static func isLocalModelRef(_ modelRef: String) -> Bool {
        self.isLocalProvider(self.modelProvider(modelRef))
    }

    private static func modelProvider(_ modelRef: String) -> String {
        modelRef.split(separator: "/", maxSplits: 1).first?.lowercased() ?? ""
    }

    /// Model services that run where the user chooses. Their endpoints may still be remote.
    static func isLocalProvider(_ provider: String) -> Bool {
        ["llama-app", "llama-cpp", "lmstudio", "ollama"].contains(provider.lowercased())
    }
}
