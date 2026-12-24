import Testing
@testable import OpenClaw

struct ChatUnifiedDiffTests {
    private let patch = """
    diff --git a/Review/PreviewLinks.swift b/Review/PreviewLinks.swift
    --- a/Review/PreviewLinks.swift
    +++ b/Review/PreviewLinks.swift
    @@ -41,3 +41,3 @@ struct PreviewLinks {
     func restore(for branch: String) {
    -  guard let saved = store[branch] else { return }
    +  guard let saved = store[branch] ?? store[previous] else { return }
       links = saved
    @@ -58,2 +58,2 @@
    -  store.removeAll()
    +  store.removeValue(forKey: branch)
     }
    \\ No newline at end of file
    """

    @Test func `numbers lines and collapses the gap between hunks`() {
        let lines = ChatUnifiedDiff.lines(self.patch)
        #expect(lines.map(\.kind) == [.ctx, .del, .add, .ctx, .skip, .del, .add, .ctx])
        #expect(lines.map(\.number) == [41, 42, 42, 43, 14, 58, 58, 59])
    }

    @Test func `marks only the changed part of a replaced line`() {
        let lines = ChatUnifiedDiff.lines(self.patch)
        let added = lines[2]
        #expect(added.changed.map { String(added.text[$0]) } == "?? store[previous] ")
        #expect(lines[1].changed == nil)
        #expect(lines[5].changed.map { String(lines[5].text[$0]) } == "All(")
        #expect(lines[6].changed.map { String(lines[6].text[$0]) } == "Value(forKey: branch")
    }

    @Test func `keeps both sides of a replaced line in a CRLF file`() {
        let patch = "@@ -1,2 +1,2 @@\r\n-old line\r\n+new line\r\n keep\r\n"
        let lines = ChatUnifiedDiff.lines(patch)
        #expect(lines.map(\.kind) == [.del, .add, .ctx])
        #expect(lines.map(\.number) == [1, 1, 2])
        #expect(lines.map(\.text) == ["old line", "new line", "keep"])
    }

    @Test func `counts omitted lines up to an empty new range`() {
        let patch = "@@ -10 +10 @@\n-a\n+b\n@@ -20 +19,0 @@\n-gone\n"
        let lines = ChatUnifiedDiff.lines(patch)
        #expect(lines.map(\.kind) == [.del, .add, .skip, .del])
        #expect(lines[2].number == 9)
    }

    @Test func `counts a blank context row that has no leading space`() {
        let patch = "@@ -1,3 +1,3 @@\n first\n\n-old\n+new\n"
        let lines = ChatUnifiedDiff.lines(patch)
        #expect(lines.map(\.kind) == [.ctx, .ctx, .del, .add])
        #expect(lines.map(\.number) == [1, 2, 3, 3])
    }
}
