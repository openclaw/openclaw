package ai.openclaw.app.gateway

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class GatewaySessionRowProjectionTest {
  private val projection = GatewaySessionRowProjection()

  @Test
  fun patchesReplaceAndRemoveFieldsAndRestoreEnvelopeReferences() {
    project("""{"session":${full("main", 1, ""","Zed":1,"alpha":{"a":1,"b":2},"stale":true""")}}""")

    assertEquals(
      json("""{"reason":"run","Zed":1,"alpha":{"b":3},"session":{"key":"main","Zed":1,"alpha":{"b":3}}}"""),
      project(
        """{"reason":"run","sessionFieldRefs":[0,1],"session":${patch("main", 1, 2, """"alpha":{"b":3}""", """"stale"""")}}""",
      ),
    )
  }

  @Test
  fun plainRowsPassThroughAndAreNotBaselines() {
    val plain = """{"session":{"key":"main","version":1}}"""
    assertEquals(json(plain), project(plain))
    assertNull(project("""{"session":${patch("main", 1, 2)}}"""))
  }

  @Test
  fun referencesAlsoRestoreFromPlainRows() {
    assertEquals(
      json("""{"label":"Notes","color":null,"session":{"label":"Notes","key":"main","color":null}}"""),
      project("""{"session":{"label":"Notes","key":"main","color":null},"sessionFieldRefs":[0,2]}"""),
    )
  }

  @Test
  fun ancestorsAndAgentsKeepSeparateBaselines() {
    project("""{"session":${full("child", 1)},"ancestorSessions":[${full("parent", 2)}]}""")
    assertNotNull(project("""{"session":${patch("parent", 2, 3)}}"""))
    val other = """"key":"child","agentId":"other""""
    project("""{"session":{$other,"version":4,"full":{$other}}}""")
    assertNotNull(project("""{"session":${patch("child", 1, 5)}}"""))
    assertNotNull(project("""{"session":{$other,"base":4,"version":6,"set":{},"remove":[]}}"""))
  }

  @Test
  fun unretainedRowsDropTheirBaseline() {
    for (base in 1..2) {
      project("""{"session":${full("main", 1)}}""")
      assertNotNull(project("""{"session":{"key":"main","version":2,"retain":false,"full":{"key":"main"}}}"""))
      assertNull(project("""{"session":${patch("main", base, 3)}}"""))
    }
  }

  @Test
  fun leastRecentlyUpdatedRowIsEvictedAtTheSharedLimit() {
    for (index in 1..1_024) project("""{"session":${full("row-$index", index)}}""")
    assertNotNull(project("""{"session":${patch("row-1", 1, 1_025)}}"""))
    project("""{"session":${full("row-1025", 1_026)}}""")

    assertNotNull(project("""{"session":${patch("row-1", 1_025, 1_027)}}"""))
    assertNotNull(project("""{"session":${patch("row-3", 3, 1_028)}}"""))
    assertNull(project("""{"session":${patch("row-2", 2, 1_029)}}"""))
  }

  @Test
  fun wrongBasesAndInvalidReferencesNeedANewBaseline() {
    for (bad in listOf(
      """{"session":${patch("main", 9, 10)}}""",
      """{"session":${patch("main", 1, 2)},"sessionFieldRefs":[1]}""",
      """{"session":${patch("main", 1, 2)},"sessionFieldRefs":[4294967296]}""",
      """{"key":"main","session":${patch("main", 1, 2)},"sessionFieldRefs":[0]}""",
    )) {
      val projection = GatewaySessionRowProjection()
      assertNotNull(projection.project(json("""{"session":${full("main", 1)}}""")))
      assertNull(bad, projection.project(json(bad)))
    }
  }

  private fun project(payload: String): JsonObject? = projection.project(json(payload))

  private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject

  private fun full(
    key: String,
    version: Int,
    fields: String = "",
  ) = """{"key":"$key","version":$version,"full":{"key":"$key"$fields}}"""

  private fun patch(
    key: String,
    base: Int,
    version: Int,
    set: String = "",
    remove: String = "",
  ) = """{"key":"$key","base":$base,"version":$version,"set":{$set},"remove":[$remove]}"""
}
