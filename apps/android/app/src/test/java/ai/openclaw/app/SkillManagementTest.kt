package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SkillManagementTest {
  private val json = Json { ignoreUnknownKeys = true }

  @Test
  fun installedStatusPreservesFallbacksCountsAndPrimitiveFlags() {
    assertTrue(parseSkillSummaries(null).isEmpty())
    val skills =
      parseSkillSummaries(
        json
          .parseToJsonElement(
            """
            [null, false, {}, {"name":" "}, {
              "name":" Fixture skill ","skillKey":" ","source":" ",
              "disabled":" true ","eligible":true,"blockedByAllowlist":"TRUE",
              "blockedByAgentFilter":"true","bundled":1,
              "missing":{"bins":["tool",null],"env":{},"config":[false],"os":[]},
              "install":[null,{}],
              "clawhub":{"valid":" true ","slug":" registry-skill ","ownerHandle":" publisher ",
                "installedVersion":" 1.2.3 ","requestedReference":" skills-sh:example/skill "}
            }, {"name":42}]
            """.trimIndent(),
          ).jsonArray,
      )

    assertEquals(listOf("Fixture skill", "42"), skills.map { it.name })
    val skill = skills.first()
    assertEquals("Fixture skill", skill.skillKey)
    assertEquals("unknown", skill.source)
    assertTrue(skill.disabled)
    assertTrue(skill.eligible)
    assertFalse(skill.blockedByAllowlist)
    assertTrue(skill.blockedByAgentFilter)
    assertFalse(skill.bundled)
    assertEquals(GatewaySkillRequirements(programs = listOf("tool")), skill.missing)
    assertEquals(skill, skills.clawHubInstall("@publisher/registry-skill", "1.2.3"))
    assertEquals(skill, skills.clawHubInstall("skills-sh:example/skill", null))
  }

  @Test
  fun availabilityNamesTheRestrictionBeforeMissingSetup() {
    val base = """"name":"Skill","eligible":false,"disabled":true,"missing":{"bins":["gh"],"anyBins":["rg","grep"],"env":["TOKEN"],"config":["tools.web"],"os":["darwin"]}"""

    fun skill(fields: String) = parseSkillSummaries(json.parseToJsonElement("[{$fields}]").jsonArray).single()

    assertEquals(GatewaySkillAvailability.GatewayRestricted, skill("$base,\"blockedByAllowlist\":true,\"blockedByAgentFilter\":true").availability)
    assertEquals(GatewaySkillAvailability.AgentRestricted, skill("$base,\"blockedByAgentFilter\":true").availability)
    assertEquals(GatewaySkillAvailability.WrongPlatform, skill(base).availability)
    assertEquals(GatewaySkillAvailability.Off, skill(base.replace("\"darwin\"", "")).availability)
    assertEquals(
      GatewaySkillAvailability.NeedsSetup,
      skill(base.replace("\"darwin\"", "").replace("\"disabled\":true", "\"disabled\":false")).availability,
    )
    assertEquals(GatewaySkillAvailability.Ready, skill(""""name":"Skill","eligible":true""").availability)
    assertEquals(
      GatewaySkillRequirements(listOf("gh"), listOf("rg", "grep"), listOf("TOKEN"), listOf("tools.web"), listOf("darwin")),
      skill(base).missing,
    )
  }

  @Test
  fun hostPlatformComesOnlyFromTheGatewayItself() {
    val phone = """{"mode":"ui","reason":"connect","platform":"android 16"}"""
    val gateway = """{"mode":"gateway","reason":"self","platform":"macos 27.2"}"""

    assertEquals("macOS", parseGatewayHostPlatform(json.parseToJsonElement("[$phone,$gateway]").jsonArray))
    assertNull(parseGatewayHostPlatform(json.parseToJsonElement("[$phone]").jsonArray))
  }

  @Test
  fun searchResultsKeepOnlyIdentifiedSkills() {
    val results =
      parseClawHubSearchResults(
        """{"results":[{"slug":" alpha ","installRef":"@alice/alpha","displayName":"Alpha","summary":"Useful","version":"1.2.3"},{"slug":"missing-name"},{"displayName":"Missing slug"}]}""",
        json,
      )

    assertEquals(
      listOf(
        GatewayClawHubSkillSummary(
          slug = "alpha",
          installRef = "@alice/alpha",
          installOnly = null,
          trustState = null,
          displayName = "Alpha",
          summary = "Useful",
          version = "1.2.3",
        ),
      ),
      results,
    )
  }

  @Test
  fun sameSlugResultsKeepSeparatePublisherReferences() {
    val results =
      parseClawHubSearchResults(
        """{"results":[{"slug":"email","installRef":"@alice/email","displayName":"Email"},{"slug":"email","installRef":"@bob/email","ownerHandle":"Bob","displayName":"Email"},{"slug":"orphan","displayName":"Orphan"}]}""",
        json,
      )

    assertEquals(listOf("@alice/email", "@bob/email", "orphan"), results.map { it.reference })
    assertEquals(listOf("@alice", "@Bob", "orphan"), results.map { it.publisher })
  }

  @Test
  fun installOnlyResultsKeepTheirSourceAndExposeNoDetailAction() {
    val results =
      parseClawHubSearchResults(
        """{"results":[{"slug":"pdf","installRef":"skills-sh:openai/skills/pdf","installOnly":true,"trustState":"not-scanned-by-clawhub","displayName":"Pdf"},{"slug":"pdf","installRef":"@awspace/pdf","displayName":"Pdf"}]}""",
        json,
      )

    val external = results.first()
    val native = results.last()
    // Rewriting the external reference to @openai/pdf would install a different skill.
    assertEquals("skills-sh:openai/skills/pdf", external.reference)
    assertFalse(external.canReadDetails)
    assertTrue(external.isUnscannedSource)
    assertTrue(native.canReadDetails)

    // Android installs this exact reference directly; it never creates a release review.
    assertEquals("skills-sh:openai/skills/pdf", external.reference)
  }

  @Test
  fun resultsWithoutTheInstallOnlyFlagKeepTheReviewFlow() {
    // A Gateway released before the flag existed omits it from every row.
    val results =
      parseClawHubSearchResults(
        """{"results":[{"slug":"email","installRef":"@alice/email","displayName":"Email"}]}""",
        json,
      )

    // Treating omission as install-only would bypass the reviewed-version step those Gateways
    // still expect.
    assertTrue(results.first().canReadDetails)
    assertFalse(results.first().isUnscannedSource)
  }

  @Test
  fun installOnlyReadbackMatchesTheRecordedReference() {
    val installed =
      listOf(
        GatewaySkillSummary(
          skillKey = "pdf",
          name = "pdf",
          description = null,
          source = "clawhub",
          emoji = null,
          disabled = false,
          eligible = true,
          blockedByAllowlist = false,
          blockedByAgentFilter = false,
          bundled = false,
          clawHubSlug = "pdf",
          clawHubValid = true,
          clawHubRequestedReference = "skills-sh:openai/skills/pdf",
        ),
      )

    // The canonical slug is "pdf", so matching by the sent reference is the only readback that
    // identifies this install without colliding with a registry skill of the same slug.
    assertEquals(installed.single(), installed.clawHubInstall("skills-sh:openai/skills/pdf", null))
    assertNull(installed.clawHubInstall("skills-sh:other/skills/pdf", null))
  }

  @Test
  fun reviewBindsTheSelectedReleaseOverAnOlderSearchResult() {
    val release = alphaRelease(version = "1.9.0")

    val reviewed =
      release.withDetail(
        """{"skill":{"displayName":"Alpha Skill","summary":"Reviewed metadata"},"selectedRelease":{"version":"2.1.0"},"latestVersion":{"version":"2.0.0"},"owner":{"displayName":"Alice","handle":"alice"}}""",
        json,
      )

    assertEquals("@alice/alpha", reviewed.installReference)
    assertEquals("@alice", reviewed.publisher)
    assertEquals("Alpha Skill", reviewed.displayName)
    assertEquals("2.1.0", reviewed.version)
    assertEquals(GatewayClawHubReleaseStage.Ready, reviewed.stage)
    assertEquals("2.0.0", release.withDetail("""{"selectedRelease":null,"latestVersion":{"version":"2.0.0"}}""", json).version)
  }

  @Test
  fun reviewSeparatesABlockFromMissingData() {
    val blocked = """{"latestVersion":{"version":"2.0.0"},"moderation":{"isMalwareBlocked":true,"summary":"Malware found."}}"""
    assertEquals(GatewayClawHubReleaseStage.Blocked("Malware found."), alphaRelease("2.0.0").withDetail(blocked, json).stage)

    assertEquals(GatewayClawHubReleaseStage.Unavailable, alphaRelease(null).withDetail("""{"owner":{"handle":"alice"}}""", json).stage)
    val withdrawn = """{"latestVersion":{"version":"2.0.0"},"downloadability":{"status":"unavailable","reason":"withdrawn"}}"""
    assertEquals(GatewayClawHubReleaseStage.Unavailable, alphaRelease("2.0.0").withDetail(withdrawn, json).stage)
  }

  @Test
  fun installParamsKeepRegistryAndTrustPolicyOnGateway() {
    for ((reference, version) in listOf("@alice/alpha" to " 1.2.3 ", "skills-sh:openai/skills/pdf" to null)) {
      val params = json.parseToJsonElement(clawHubInstallParams(reference, version, agentId = "beta")).jsonObject
      val expectedKeys = setOf("agentId", "source", "slug", "timeoutMs") + if (version == null) emptySet() else setOf("version")

      assertEquals(expectedKeys, params.keys)
      assertEquals("clawhub", params.getValue("source").jsonPrimitive.content)
      assertEquals(reference, params.getValue("slug").jsonPrimitive.content)
      assertEquals(version?.trim(), params["version"]?.jsonPrimitive?.content)
      assertEquals(120_000, params.getValue("timeoutMs").jsonPrimitive.int)
    }
  }

  @Test
  fun rejectionShowsWhatStoppedTheInstall() {
    fun stage(
      trustCode: String?,
      warning: String?,
    ) = clawHubRejectionStage(
      ErrorShape(
        code = "UNAVAILABLE",
        message = "Install refused",
        details = GatewayErrorDetails(code = null, canRetryWithDeviceToken = false, recommendedNextStep = null, clawhubWarning = warning, clawhubTrustCode = trustCode),
      ),
    )

    assertEquals(GatewayClawHubReleaseStage.Blocked("Audit details."), stage("clawhub_download_blocked", "  Audit details.\n "))
    assertEquals(GatewayClawHubReleaseStage.Unverified(null), stage("clawhub_security_unavailable", " "))
    assertEquals(GatewayClawHubReleaseStage.Failed("Install refused\n\nAudit details."), stage(null, "Audit details."))
  }

  @Test
  fun unknownInstallReadbackUsesClawHubProvenanceSlug() {
    val skill =
      GatewaySkillSummary(
        skillKey = "custom-frontmatter-key",
        name = "Custom display name",
        description = null,
        source = "openclaw-managed",
        emoji = null,
        disabled = false,
        eligible = true,
        blockedByAllowlist = false,
        blockedByAgentFilter = false,
        bundled = false,
        clawHubSlug = "registry-slug",
        clawHubValid = true,
        clawHubOwnerHandle = "registry-owner",
        clawHubInstalledVersion = "1.2.3",
      )

    val installed = listOf(skill)
    assertEquals(skill, installed.clawHubInstall("registry-slug", "1.2.3"))
    assertEquals(skill, installed.clawHubInstall("registry-slug", null))
    assertEquals(skill, installed.clawHubInstall("@registry-owner/registry-slug", "1.2.3"))
    assertNull(installed.clawHubInstall("@other-owner/registry-slug", "1.2.3"))
    assertNull(installed.clawHubInstall("registry-slug", "1.2.4"))
    assertNull(listOf(skill.copy(clawHubValid = false)).clawHubInstall("registry-slug", "1.2.3"))
    assertNull(installed.clawHubInstall("custom-frontmatter-key", "1.2.3"))
  }

  private fun alphaRelease(version: String?) =
    GatewayClawHubSkillSummary("alpha", "@alice/alpha", null, null, "Alpha", null, version)
      .toRelease(agentId = null, stage = GatewayClawHubReleaseStage.Loading)
}
