import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ANALYZER = Path(__file__).resolve().parents[2] / "scripts/perf/run-tool-retention-counts.py"


def tool_snapshot(edge_kind, edge_label):
    graph = [
        ("root", [("property", "frame", 1)]),
        ("AsyncContextFrame", [(edge_kind, edge_label, 2)]),
        ("Tool", [("property", "openclaw.beforeToolCallWrapped", 3)]),
        ("Marker", []),
    ]
    kinds = ["property", "internal", "weak", "shortcut"]
    fields = ["type", "name", "id", "self_size", "edge_count"]
    names = [name for name, _ in graph]
    labels = [label for _, links in graph for _, label, _ in links]
    strings = list(dict.fromkeys(names + labels))
    nodes, edges = [], []
    for index, (name, links) in enumerate(graph):
        nodes.extend([0, strings.index(name), index * 2 + 1, 0, len(links)])
        for kind, label, target in links:
            edges.extend([kinds.index(kind), strings.index(label), target * len(fields)])
    return {
        "snapshot": {
            "meta": {
                "node_fields": fields,
                "node_types": [["object"], "string", "number", "number", "number"],
                "edge_fields": ["type", "name_or_index", "to_node"],
                "edge_types": [kinds, "string_or_number", "node"],
            },
        },
        "strings": strings,
        "nodes": nodes,
        "edges": edges,
    }


class RetainingPathsTest(unittest.TestCase):
    def test_only_strong_edges_attribute_wrapped_tools_to_the_frame(self):
        cases = [
            ("property", "tool", 1),
            ("internal", "value", 1),
            ("weak", "weak tool", 0),
            ("shortcut", "debugger", 0),
            ("internal", "1 / part of key (Object) -> value (Object)", 0),
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "tool.heapsnapshot"
            for kind, label, expected in cases:
                with self.subTest(kind=kind, label=label):
                    path.write_text(json.dumps(tool_snapshot(kind, label)), encoding="utf-8")
                    report = json.loads(subprocess.check_output([sys.executable, ANALYZER, path]))
                    owners = [{"owners": ["AsyncContextFrame"], "tools": 1}] if expected else []
                    self.assertEqual(report["wrappedToolObjects"], 1)
                    self.assertEqual(report["strongReachableToolsExcludingEphemerons"], expected)
                    self.assertEqual(report["toolRootPathKnownOwners"], owners)


if __name__ == "__main__":
    unittest.main()
