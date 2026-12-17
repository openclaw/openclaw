package ai.openclaw.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.CharacterCodingException

class V2RemoteInputTest {
  @Test
  fun preservesApprovalAndKitTextButAcceptsASingleTokenLine() {
    val approval = """{"binding":{},"grant":{},"relayUrl":"https://relay.invalid","routeText":"{}","previousRoute":null}"""
    assertEquals(approval, V2RemoteFile.Approval.read(approval.byteInputStream()))
    assertEquals("kit\n", V2RemoteFile.Kit.read("kit\n".byteInputStream()))
    assertEquals("test.id.token", V2RemoteFile.SignIn.read("test.id.token\r\n".byteInputStream()))
    assertThrows(IllegalArgumentException::class.java) { V2RemoteFile.SignIn.read("first\nsecond".byteInputStream()) }
    assertThrows(IllegalArgumentException::class.java) { V2RemoteFile.SignIn.read(" \n".byteInputStream()) }
  }

  @Test
  fun rejectsEmptyMalformedAndOversizedInputs() {
    for ((file, max) in listOf(V2RemoteFile.Approval to 262144, V2RemoteFile.Kit to 32768, V2RemoteFile.SignIn to 16384)) {
      assertEquals(max, file.read("a".repeat(max).byteInputStream()).length)
      assertThrows(IllegalArgumentException::class.java) { file.read("a".repeat(max + 1).byteInputStream()) }
      assertThrows(IllegalArgumentException::class.java) { file.read("".byteInputStream()) }
      assertThrows(CharacterCodingException::class.java) { file.read(byteArrayOf(0xC3.toByte()).inputStream()) }
    }
  }

  @Test
  fun admitsOnlyTheCurrentLocalControlOrigin() {
    val page = V2RemotePage("http://session.localhost:41921/")
    assertTrue(page.allows(page.url))
    assertTrue(page.allows("http://session.localhost:41921/assets/app.js?rev=42#view"))
    for (url in listOf(
      "http://session.localhost:41922/",
      "https://session.localhost:41921/",
      "http://other.localhost:41921/",
      "http://session.localhost:41921@other.invalid/",
      "http://other.invalid@session.localhost:41921/",
      "http://session.localhost.invalid:41921/",
      "http://session.localhost:41921\\@other.invalid/",
      "content://session.localhost:41921/",
      "file:///index.html",
      "javascript:void(0)",
      "about:blank",
    )) {
      assertFalse(url, page.allows(url))
    }
    for (url in listOf("http://remote.invalid:8123/", "http://name@session.localhost:8080/", "http://session.localhost/", "https://session.localhost:8080/")) {
      assertThrows(IllegalArgumentException::class.java) { V2RemotePage(url) }
    }
  }
}
