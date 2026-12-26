import { describe, expect, it } from "vitest";
import { scanShellOperatorKinds } from "./topology-scan.js";

describe("scanShellOperatorKinds", () => {
  it.each([
    ["true ==$\ntouch x", ["newline-sequence"]],
    ["true ==;touch x ]", ["sequence"]],
    ["true ==|touch x ]", ["pipe"]],
    ["id; uptime", ["sequence"]],
    ["df -h | head -3 | wc -l", ["pipe", "pipe"]],
    ['echo "a; b"; id', ["sequence"]],
    ["a && b || c", ["and", "or"]],
    ["a |& b", ["stderr-pipe"]],
    ["a;\nid", ["sequence"]],
    ["a |\nid", ["pipe"]],
    ["a\n\nid", ["newline-sequence"]],
    ["id;", []],
    ["id &", []],
    ["id\n\n", []],
    ["id;\n", []],
    ["id |\n", []],
    ["echo hi # comment && whoami\nid", ["newline-sequence"]],
    ["echo 'a; b'", []],
    ["echo $'a;b'", []],
    ["true $'\\\\'#\ntouch x\\'", ["newline-sequence"]],
    ["[[ -f a && -f b ]]", []],
    ["[[ a =~ b|c ]]", []],
    ["(( i++ + ++j ))", []],
    ["echo a # ;\necho b", ["newline-sequence"]],
    ["echo [[", []],
    ["echo [[ a && b ]]", ["and"]],
    ["echo [[ true ==$\ntouch x ]]", ["newline-sequence"]],
    ["true; [[ -f a && -f b ]]", ["sequence"]],
    ["true\n[[ -f a && -f b ]]", ["newline-sequence"]],
    ["case x in x) true ;; esac", []],
    ["case x in x|y) true ;; esac", []],
    ["case x in x) true ;; esac; true", ["sequence"]],
    ["true \\>| true", ["pipe"]],
    ["cat \\\nSKILL.md", []],
    ["echo a\\\nb", []],
    ["true ^ ``\ntouch x", ["newline-sequence"]],
    ["echo $(id)", []],
    ["echo `id`", []],
    ["echo $(a;b) && id", ["and"]],
    ["echo ${x:-a;b}; id", ["sequence"]],
    ["cmd 2>&1; id", ["sequence"]],
    ["cmd &>out; id", ["sequence"]],
    ["cmd >|out; id", ["sequence"]],
  ] as const)("scans ordinary shell text %j", (source, expected) => {
    expect(scanShellOperatorKinds(source)).toEqual(expected);
  });

  it.each(["echo <(id)", "echo $[1]"])("declines unmodelled shell syntax %j", (source) => {
    expect(scanShellOperatorKinds(source)).toBeNull();
  });
});
