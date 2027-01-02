package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.SessionDiffFile
import ai.openclaw.app.chat.parseSessionDiffPatch
import org.commonmark.node.FencedCodeBlock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class SessionDiffSelectionTest {
  @Test
  fun selectedMarkdownRemainsOneCodeBlockWithItsOriginalText() {
    val code = "```ts\nconst timeout = 1000;\n```\n````"
    val file = SessionDiffFile("notes.md", "added", 4, 0)
    val view = SessionDiffFileView(file, parseSessionDiffPatch("@@ -0,0 +1,4 @@\n" + code.lineSequence().joinToString("\n") { "+$it" }))
    val selection = requireNotNull(SessionDiffSelection.start(view, 1)).select(view.lines.lastIndex)!!
    val document = parseChatMarkdown(selection.chatReference("Uncommitted"))
    val block = document.lastChild as FencedCodeBlock
    assertEquals("md", block.info)
    assertEquals("$code\n", block.literal)
    assertEquals(document.firstChild, block.previous)
  }

  @Test
  fun referencesStayOnTheirOriginalSideAndNeverBridgeMissingHunks() {
    val file = SessionDiffFile("new/name.cpp", "renamed", 2, 1, oldPath = "old/name.cpp")
    val view = SessionDiffFileView(file, parseSessionDiffPatch("@@ -71,2 +81,3 @@\n-\tbefore();\n+\tafter();\n+extra();\n shared();\n@@ -200 +300 @@\n later();\n"))
    val before = requireNotNull(requireNotNull(SessionDiffSelection.start(view, 1)).select(4))
    assertEquals("\tbefore();\nshared();", before.text)
    assertEquals(
      "old/name.cpp:71-72 (Before | Uncommitted)\n```cpp\n\tbefore();\nshared();\n```",
      before.chatReference("Uncommitted"),
    )
    assertFalse(before.contains(2))
    // A line on the other side, or in another hunk, starts a new selection.
    val after = requireNotNull(before.select(2))
    assertEquals("\tafter();", after.text)
    assertEquals("\tafter();\nextra();\nshared();", requireNotNull(after.select(4)).text)
    assertEquals("later();", requireNotNull(after.select(view.lines.lastIndex)).text)
    assertNull(SessionDiffSelection.start(view, 0))
  }
}
