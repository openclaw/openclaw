import Foundation
import OpenClawProtocol
import Testing

struct GatewayModelsCompatibilityTests {
    @Test
    func `required nullable initializers accept scalar and nil values`() {
        let title = "Session title"
        let result = SessionsTitlePrepareResult(title: title)
        let cleared = SessionsTitlePrepareResult(title: nil)
        let constructedTitle: String? = result.title

        #expect(constructedTitle == title)
        #expect(cleared.title == nil)
    }

    @Test(arguments: [#"null"#, #""Session title""#])
    func `required nullable strings retain their key`(_ value: String) throws {
        let result = try JSONDecoder().decode(
            SessionsTitlePrepareResult.self,
            from: Data(#"{"title":\#(value)}"#.utf8))
        let title: String? = result.title
        let encoded = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(result)) as? [String: Any])

        if value == "null" {
            #expect(title == nil)
            #expect(encoded["title"] is NSNull)
        } else {
            #expect(title == "Session title")
            #expect(encoded["title"] as? String == title)
        }
    }

    @Test(arguments: [#"{}"#, #"{"title":42}"#, #"{"title":true}"#, #"{"title":[]}"#])
    func `required nullable strings reject missing keys and other types`(_ json: String) {
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(SessionsTitlePrepareResult.self, from: Data(json.utf8))
        }
    }

    @Test(arguments: [#"null"#, "1.25"])
    func `required nullable numbers retain their key`(_ value: String) throws {
        let event = try JSONDecoder().decode(
            ProgressCardChangedEvent.self,
            from: Data(#"{"sessionKey":"main","revision":\#(value)}"#.utf8))
        let revision: Double? = event.revision
        let encoded = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(event)) as? [String: Any])

        if value == "null" {
            #expect(revision == nil)
            #expect(encoded["revision"] is NSNull)
        } else {
            #expect(revision == 1.25)
            #expect(encoded["revision"] as? Double == revision)
        }
    }

    @Test(arguments: [#"{"sessionKey":"main"}"#, #"{"sessionKey":"main","revision":"1"}"#])
    func `required nullable numbers reject missing keys and other types`(_ json: String) {
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(ProgressCardChangedEvent.self, from: Data(json.utf8))
        }
    }

    private func identityFactsPayload(expiration: String?) -> Data {
        let expirationField = expiration.map { #","accessExpiresAtMs":\#($0)"# } ?? ""
        let json = #"""
        {"source":"system-detected","credentialKind":"native","credentialState":"available",
         "account":null,"gitAuthor":{"name":null,"email":null},"evidence":"none"\#(expirationField),
         "refreshState":"not_applicable",
         "oauthScopes":[],"repositoryGrants":"unknown"}
        """#
        return Data(json.utf8)
    }

    @Test(arguments: [#"null"#, "1797200000000"])
    func `required nullable integers retain 64-bit values and their key`(_ value: String) throws {
        let facts = try JSONDecoder().decode(
            GitHubIdentityFacts.self,
            from: self.identityFactsPayload(expiration: value))
        let expiration: Int64? = facts.accessexpiresatms
        let encoded = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(facts)) as? [String: Any])

        if value == "null" {
            #expect(expiration == nil)
            #expect(encoded["accessExpiresAtMs"] is NSNull)
        } else {
            #expect(expiration == 1_797_200_000_000)
            #expect(encoded["accessExpiresAtMs"] as? Int64 == expiration)
        }
    }

    @Test(arguments: [Optional<String>.none, "1.5", #""1797200000000""#, "true"])
    func `required nullable integers reject missing keys and other types`(_ value: String?) {
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(
                GitHubIdentityFacts.self,
                from: self.identityFactsPayload(expiration: value))
        }
    }

    @Test(arguments: [false, true])
    func `plugin catalog channel ownership decodes old and current payloads`(hasOwnership: Bool) throws {
        let ownership = hasOwnership ? #","channelIds":["agent-system-github"]"# : ""
        let entry = try JSONDecoder().decode(
            PluginCatalogEntry.self,
            from: Data(
                #"{"id":"agent-system","name":"Agent System","installed":true,"enabled":true,"state":"enabled"\#(ownership)}"#
                    .utf8))

        #expect(entry.id == "agent-system")
        #expect(entry.channelids == (hasOwnership ? ["agent-system-github"] : nil))
    }

    @Test(arguments: ["allowed", "denied", "expired", "cancelled"])
    func `terminal approval sources remain generic dictionaries`(_ status: String) throws {
        let expectedSource = ["agentId": "main", "sessionKey": "agent:main:approval"]
        var payload: [String: Any] = [
            "id": "approval-1",
            "urlPath": "/approve/approval-1",
            "createdAtMs": 1,
            "expiresAtMs": 2,
            "resolvedAtMs": 2,
            "status": status,
            "source": expectedSource,
            "presentation": [
                "kind": "system-agent",
                "title": "Apply change",
                "description": "Synthetic approval",
                "proposalHash": String(repeating: "0", count: 64),
                "allowedDecisions": ["allow-once", "deny"],
            ],
            "reason": status == "expired" ? "timeout" : status == "cancelled" ? "run-aborted" : "user",
        ]
        if status == "allowed" || status == "denied" {
            payload["decision"] = status == "allowed" ? "allow-once" : "deny"
        }
        let snapshot = try JSONDecoder().decode(
            TerminalApprovalSnapshot.self,
            from: JSONSerialization.data(withJSONObject: payload))
        let source: [String: AnyCodable]? = switch snapshot {
        case let .allowed(value): value.source
        case let .denied(value): value.source
        case let .expired(value): value.source
        case let .cancelled(value): value.source
        }
        #expect(source?["sessionKey"]?.value as? String == expectedSource["sessionKey"])
        let encoded = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? [String: Any])
        #expect(encoded["source"] as? [String: String] == expectedSource)
    }

    @Test
    func `agents workspace encoding remains AnyCodable`() {
        let file = AgentsWorkspaceFile(
            path: "notes.txt",
            name: "notes.txt",
            size: 5,
            updatedatms: 1,
            mimetype: "text/plain",
            encoding: AnyCodable("utf8"),
            content: "hello")

        #expect(file.encoding.value as? String == "utf8")
    }

    private func roundTripGatewayFrame(_ json: String) throws -> GatewayFrame {
        let decoded = try JSONDecoder().decode(GatewayFrame.self, from: Data(json.utf8))
        let encoded = try JSONEncoder().encode(decoded)
        return try JSONDecoder().decode(GatewayFrame.self, from: encoded)
    }

    @Test
    func `optional fields stay additive around required fields`() {
        let params = PluginApprovalRequestParams(
            title: "Install plugin",
            description: "Review requested")

        #expect(params.pluginid == nil)
        #expect(params.approvalreviewerdeviceids == nil)
    }

    @Test
    func `optional fields stay additive before trailing required fields`() {
        let params = MessageActionParams(
            channel: "slack",
            action: "member-info",
            params: [:],
            idempotencykey: "test")

        #expect(params.accountid == nil)
        #expect(params.requesteraccountid == nil)
    }

    @Test
    func `strict literal model optional fields default to nil`() {
        let result = PluginsSessionActionSuccessResult()

        #expect(result.ok)
        #expect(result.result == nil)
    }

    @Test
    func `session group results decode older gateway payloads`() throws {
        let list = try JSONDecoder().decode(
            SessionsGroupsListResult.self,
            from: Data(#"{"groups":[]}"#.utf8))
        let mutation = try JSONDecoder().decode(
            SessionsGroupsMutationResult.self,
            from: Data(#"{"ok":true,"groups":[]}"#.utf8))

        #expect(list.sectionorder == nil)
        #expect(mutation.sectionorder == nil)
    }

    @Test
    func `session sharing decodes present unknown and absent actor evidence`() throws {
        let presentList = try JSONDecoder().decode(
            SessionMembersListResult.self,
            from: Data(
                #"{"sessionKey":"main","members":[{"identityId":"present","addedBy":"profile-ada","addedAt":1}],"identities":[],"role":"owner","allowedVisibilities":["shared"]}"#
                    .utf8))
        let principalLessList = try JSONDecoder().decode(
            SessionMembersListEvidenceResult.self,
            from: Data(
                #"{"sessionKey":"main","members":[{"identityId":"unknown","addedByState":"unknown","addedAt":2},{"identityId":"absent","addedAt":3}],"identities":[],"role":"owner","allowedVisibilities":["shared"]}"#
                    .utf8))

        #expect(presentList.members[0].addedby == "profile-ada")
        #expect(principalLessList.members[0].addedby == nil)
        #expect(principalLessList.members[0].addedbystate == "unknown")
        #expect(principalLessList.members[1].addedby == nil)
        #expect(principalLessList.members[1].addedbystate == nil)
        for member in [
            #"{"identityId":"unknown","addedByState":"unknown","addedAt":2}"#,
            #"{"identityId":"absent","addedAt":3}"#,
        ] {
            #expect(throws: DecodingError.self) {
                try JSONDecoder().decode(
                    SessionMembersListResult.self,
                    from: Data(
                        #"{"sessionKey":"main","members":[\#(member)],"identities":[],"role":"owner","allowedVisibilities":["shared"]}"#
                            .utf8))
            }
        }

        let present = try JSONDecoder().decode(
            SessionSharingEvent.self,
            from: Data(
                #"{"action":"visibility","sessionKey":"main","agentId":"main","actor":{"type":"human","id":"profile-ada"},"ts":1}"#
                    .utf8))

        #expect(present.actor.id == "profile-ada")

        let principalLess = try JSONDecoder().decode(
            [SessionSharingEvidenceEvent].self,
            from: Data(
                #"[{"action":"member-added","sessionKey":"main","agentId":"main","actorState":"unknown","identityId":"member","ts":2},{"action":"member-removed","sessionKey":"main","agentId":"main","identityId":"member","ts":3}]"#
                    .utf8))

        #expect(principalLess[0].actorstate == "unknown")
        #expect(principalLess[1].actorstate == nil)
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(
                SessionSharingEvent.self,
                from: Data(
                    #"{"action":"member-added","sessionKey":"main","agentId":"main","actorState":"unknown","identityId":"member","ts":2}"#
                        .utf8))
        }
    }

    @Test
    func `device pair setup results decode older gateway payloads`() throws {
        let result = try JSONDecoder().decode(
            DevicePairSetupCodeResult.self,
            from: Data(
                #"{"setupCode":"opaque-code","gatewayUrl":"wss://gateway.example","auth":"token","urlSource":"gateway.remote.url"}"#
                    .utf8))

        #expect(result.setupid == nil)
        #expect(result.expiresatms == nil)
        #expect(result.setupcode == "opaque-code")
    }

    @Test
    func `generated models ignore additive gateway fields`() throws {
        let result = try JSONDecoder().decode(
            SessionsGroupsListResult.self,
            from: Data(#"{"groups":[],"futureField":{"ignored":true}}"#.utf8))

        #expect(result.groups.isEmpty)
        #expect(result.sectionorder == nil)
    }

    @Test
    func `request frames round trip current payloads`() throws {
        let frame = try self.roundTripGatewayFrame(
            #"{"type":"req","id":"req-1","method":"sessions.list","params":{"limit":20}}"#)

        guard case let .req(request) = frame else {
            Issue.record("Expected a request frame")
            return
        }
        let params = try #require(request.params?.value as? [String: AnyCodable])

        #expect(request.id == "req-1")
        #expect(request.method == "sessions.list")
        #expect(params["limit"] == AnyCodable(20))
    }

    @Test
    func `request frames round trip native numeric parameters`() throws {
        let readings: [Any] = [
            Int8(0), UInt8(1), Int16.min, Int32(-42), UInt32.max, UInt.max,
            true, NSNumber(value: false), NSNumber(value: 1),
        ]
        let params = AnyCodable([
            "port": AnyCodable(UInt16(18789)),
            "sample": AnyCodable(Float(0.5)),
            "nested": AnyCodable(["readings": readings]),
        ])
        let request = RequestFrame(type: "req", id: "req-1", method: "test.numeric", params: params)
        let data = try JSONEncoder().encode(request)
        let decoded = try #require(JSONDecoder().decode(RequestFrame.self, from: data).params)
        let json = """
        {"port":18789,"sample":0.5,"nested":{"readings":[
          0,1,-32768,-42,4294967295,\(UInt.max),true,false,1
        ]}}
        """

        let expected = try JSONDecoder().decode(AnyCodable.self, from: Data(json.utf8))
        #expect(decoded == expected)
        #expect(Set([params, decoded]).count == 1)
    }

    @Test
    func `response frames round trip current payloads`() throws {
        let frame = try self.roundTripGatewayFrame(
            """
            {"type":"res","id":"req-1","ok":true,"payload":{"values":[
              true,1,false,0,"1",null,-42,0.25,9007199254740993,18446744073709551615
            ],"nextOffset":null}}
            """)

        guard case let .res(response) = frame else {
            Issue.record("Expected a response frame")
            return
        }
        let payload = try #require(response.payload?.value as? [String: AnyCodable])

        #expect(response.id == "req-1")
        #expect(response.ok)
        let values = try #require(payload["values"]?.value as? [AnyCodable])
        #expect(values == [
            AnyCodable(true), AnyCodable(1), AnyCodable(false), AnyCodable(0), AnyCodable("1"), AnyCodable(NSNull()),
            AnyCodable(-42), AnyCodable(0.25), AnyCodable(Int64(9_007_199_254_740_993)), AnyCodable(UInt64.max),
        ])
        #expect(payload["nextOffset"]?.value is NSNull)
        #expect(payload["offset"] == nil)
    }

    @Test
    func `event frames round trip current payloads`() throws {
        let frame = try self.roundTripGatewayFrame(
            #"{"type":"event","event":"tick","payload":{"ts":123},"seq":7,"stateVersion":{"presence":2,"health":3}}"#)

        guard case let .event(event) = frame else {
            Issue.record("Expected an event frame")
            return
        }
        let payload = try #require(event.payload?.value as? [String: AnyCodable])

        #expect(event.event == "tick")
        #expect(event.seq == 7)
        #expect(event.stateversion?.presence == 2)
        #expect(event.stateversion?.health == 3)
        #expect(payload["ts"] == AnyCodable(123))
    }

    @Test
    func `chat send canonical initializer stays unambiguous`() {
        let params = ChatSendParams(
            sessionkey: "main",
            message: "hello",
            idempotencykey: "test")
        let legacyParams = ChatSendParams(
            sessionkey: "main",
            message: "hello",
            fastmode: true,
            idempotencykey: "test")

        #expect(params.agentid == nil)
        #expect(params.fastmodevalue == nil)
        #expect(legacyParams.fastmode == true)
    }

    @Test
    func `agent update model keeps legacy source compatibility and nullable wire semantics`() throws {
        let legacyParams = AgentsUpdateParams(agentid: "work", model: "openai/gpt-5.6")
        let omittedParams = AgentsUpdateParams(agentid: "work")
        let clearedParams = AgentsUpdateParams(agentid: "work", modelvalue: AnyCodable(NSNull()))

        #expect(legacyParams.model == "openai/gpt-5.6")
        #expect(omittedParams.modelvalue == nil)

        let legacyJSON = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(legacyParams))
                as? [String: Any])
        let omittedJSON = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(omittedParams))
                as? [String: Any])
        let clearedJSON = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(clearedParams))
                as? [String: Any])

        #expect(legacyJSON["model"] as? String == "openai/gpt-5.6")
        #expect(omittedJSON["model"] == nil)
        #expect(clearedJSON["model"] is NSNull)

        let decodedOmitted = try JSONDecoder().decode(
            AgentsUpdateParams.self,
            from: Data(#"{"agentId":"work"}"#.utf8))
        let decodedCleared = try JSONDecoder().decode(
            AgentsUpdateParams.self,
            from: Data(#"{"agentId":"work","model":null}"#.utf8))
        let reencodedCleared = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(decodedCleared))
                as? [String: Any])

        #expect(decodedOmitted.modelvalue == nil)
        #expect(decodedCleared.modelvalue?.value is NSNull)
        #expect(reencodedCleared["model"] is NSNull)
    }
}
