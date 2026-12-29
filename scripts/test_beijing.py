"""Safety checks for Beijing's OSM/Overture merge, with tiny synthetic fixtures."""

import unittest

from build_beijing import (
    Beijing,
    apply_local_corrections,
    attach_routes,
    attach_signs,
    candidate_tags,
    overlay,
)


def source(record, prop=""):
    return {"dataset": "OpenStreetMap", "property": prop, "record_id": record}


def road(width=5, revision=2):
    return {"sources": [source(f"w12@{revision}")], "width_rules": [{"value": width}]}


class MergeTest(unittest.TestCase):
    def setUp(self):
        self.graph = Beijing()
        self.graph.versions[12] = 2
        self.tags = {"highway": "primary"}
        self.graph.ways[12] = {"tags": self.tags}

    def test_revision(self):
        row = road()
        row["sources"][0]["dataset"] = "different"
        matched, stale, _, _ = overlay(self.graph, [row, road(revision=1)])
        self.assertEqual((matched, stale), (set(), {12}))
        self.assertNotIn("width", self.tags)

    def test_disagreeing_splits(self):
        self.assertFalse(overlay(self.graph, [road(), road(6)])[2])
        self.assertFalse(overlay(self.graph, [road(), {"sources": road()["sources"]}])[2])
        self.assertEqual(overlay(self.graph, [road(), road()])[3], {"width": 1})
        self.assertEqual(self.tags["width"], "5")

    def test_estimate_is_not_a_measured_width_or_limit(self):
        self.tags["est_width"] = "3"
        self.assertFalse(overlay(self.graph, [road(3.0)])[2])
        self.assertEqual(self.graph.ways[12]["overture"]["estimatedWidthMeters"], 3.0)
        self.assertNotIn("width", self.tags)
        self.assertNotIn("maxwidth", self.tags)

    def test_existing_tags(self):
        self.tags.update({"name": "原名", "maxspeed:forward": "50", "width": "6", "bridge": "no"})
        item = road()
        item.update(
            names={"rules": [{"variant": "common", "value": "另一个名字"}]},
            speed_limits=[{"max_speed": {"unit": "km/h", "value": 80}}],
            road_flags=[{"values": ["is_tunnel"]}],
        )
        self.assertFalse(overlay(self.graph, [item])[2])
        self.assertEqual(self.tags["width"], "6")

    def test_partial_or_conditional(self):
        item = road()
        item["width_rules"][0]["between"] = [0.2, 0.6]
        item.update(
            road_surface=[{"value": "concrete", "when": {"heading": "forward"}}],
            speed_limits=[
                {"max_speed": {"unit": "mph", "value": 50}},
                {"max_speed": {"unit": "km/h", "value": 80}, "is_max_speed_variable": True},
            ],
        )
        self.assertEqual(candidate_tags(item, [0, 1]), {})
        self.assertEqual(candidate_tags(item, [0.2, 0.6]), {"width": "5"})

    def test_route_evidence(self):
        r = {"relation": 3, "version": 4, "network": "CN:expressway", "role": "", "ref": "G6"}
        self.graph.routes[12].append(r)
        row = {
            "sources": [source("w12@2"), source("r3@4", "/routes")],
            "routes": [{"network": r["network"], "ref": r["ref"]}],
        }
        _, _, enriched, changes = overlay(self.graph, [row])
        self.assertTrue(r["verifiedByOverture"])
        self.assertEqual(attach_routes(self.graph, enriched, changes), {})
        self.assertEqual(self.tags["ref"], "G6")
        self.assertEqual(changes, {"ref": 1})

    def test_ambiguous_and_unverified_routes(self):
        r = {"relation": 3, "version": 5, "network": "CN:expressway", "role": "", "ref": "G6"}
        self.graph.routes[12].extend([r, dict(r, relation=4, ref="G7"), dict(r, relation=5, ref="AH1")])
        row = {
            "sources": [source("w12@2"), source("r3@4", "/routes")],
            "routes": [{"network": r["network"], "ref": r["ref"]}],
        }
        _, _, enriched, changes = overlay(self.graph, [row])
        self.assertNotIn("verifiedByOverture", r)
        self.assertEqual(attach_routes(self.graph, enriched, changes), {"int_ref": 1})
        self.assertNotIn("ref", self.tags)
        self.assertEqual(self.tags["int_ref"], "AH1")

    def test_junction_direction_and_ambiguity(self):
        self.graph.points[5] = (116, 40)
        self.graph.node_tags[5] = {"highway": "motorway_junction", "ref": "12B", "exit_to": "主路"}
        ramp = self.graph.ways[12]
        ramp["nodes"] = [4, 5]
        self.tags.update(highway="motorway_link", oneway="yes")
        self.assertFalse(attach_signs(self.graph)["propagated"])
        self.tags["oneway"] = "-1"
        self.graph.ways[13] = {"nodes": [5, 6], "tags": {"highway": "trunk_link", "oneway": "yes"}}
        self.assertFalse(attach_signs(self.graph)["propagated"])
        del self.graph.ways[13]
        self.tags["destination"] = "已有路牌"
        self.assertEqual(attach_signs(self.graph)["propagated"], {"junction:ref": 1})
        self.assertEqual(self.tags["destination"], "已有路牌")
        self.assertEqual(self.tags["junction:ref"], "12B")

    def test_correction_must_match_geometry(self):
        self.graph.ways[571735087] = {"nodes": [1, 2], "tags": {"name": "软件园北街"}}
        with self.assertRaisesRegex(ValueError, "软件园北街"):
            apply_local_corrections(self.graph)


if __name__ == "__main__":
    unittest.main()
