"""Build full Beijing SmartMap tiles. OSM owns geometry, traffic rules and way IDs."""

import argparse
import json
import re
import runpy
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path

import osmium
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[1]
RoadExtract = runpy.run_path(str(ROOT / "build-road-tiles.py"))["RoadExtract"]
LINKS = {"motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
JUNCTION = "motorway_junction"


class Beijing(RoadExtract):
    def __init__(self):
        super().__init__()
        self.versions = {}
        self.routes = defaultdict(list)

    def node(self, node):
        # RoadExtract.write only serializes nodes referenced by driving ways.
        # Preserve all their tags, including entrance, signs, direction, lanes,
        # conditional limits and new tags that a fixed whitelist would discard.
        if node.tags:
            self.node_tags[node.id] = dict(node.tags)

    def way(self, way):
        super().way(way)
        if way.id in self.ways:
            self.versions[way.id] = way.version

    def relation(self, rel):
        super().relation(rel)
        if rel.tags.get("type") != "route" or rel.tags.get("route") != "road":
            return
        info = {k: rel.tags[k] for k in ("network", "name", "ref", "wikidata") if k in rel.tags}
        if not info:
            return
        for member in rel.members:
            if (
                member.type == "w"
                and member.ref in self.ways
                and member.role in ("", "forward", "backward")
            ):
                self.routes[member.ref].append(
                    dict(info, relation=rel.id, version=rel.version, role=member.role)
                )


def covers(rule, span):
    lo, hi = rule.get("between") or (0, 1)
    return 0 <= lo <= span[0] < span[1] <= hi <= 1


def candidate_tags(row, span):
    """Only unambiguous, unconditional attributes spanning this entire source slice."""
    out = defaultdict(set)

    def rules(key):
        return [r for r in row.get(key) or [] if covers(r, span) and not r.get("when")]

    for rule in (row.get("names") or {}).get("rules") or []:
        if (
            rule["variant"] == "common"
            and rule.get("language") in (None, "zh", "zh-Hans")
            and not rule.get("side")
            and not rule.get("perspectives")
            and covers(rule, span)
        ):
            out["name"].add(rule["value"])
    for rule in rules("road_surface"):
        if rule["value"] in ("paved", "unpaved", "gravel", "dirt", "asphalt", "concrete"):
            out["surface"].add(rule["value"])
    for rule in rules("width_rules"):
        if isinstance(rule["value"], (int, float)) and 0 < rule["value"] < 100:
            out["width"].add(str(rule["value"]))
    for rule in rules("speed_limits"):
        speed = rule.get("max_speed") or {}
        if (
            not rule.get("is_max_speed_variable")
            and speed.get("unit") == "km/h"
            and 0 < (speed.get("value") or 0) <= 120
        ):
            out["maxspeed"].add(str(speed["value"]))
    for rule in rules("level_rules"):
        if rule["value"] and -5 <= rule["value"] <= 5:
            out["layer"].add(str(rule["value"]))
    for rule in rules("road_flags"):
        for flag in rule["values"]:
            if flag in ("is_bridge", "is_tunnel", "is_covered"):
                out[flag[3:]].add("yes")
    if "bridge" in out and "tunnel" in out:
        del out["bridge"], out["tunnel"]
    return {k: next(iter(v)) for k, v in out.items() if len(v) == 1}


def overlay(graph, rows):
    """Intersect candidates from every split of a way. Never spatially snap to parallel roads."""
    common = {}
    route_evidence = defaultdict(set)
    changed, stale, matched = Counter(), set(), set()
    for row in rows:
        sources = row["sources"] or []
        relations = {
            s["record_id"]
            for s in sources
            if s.get("property") == "/routes" and s["dataset"] == "OpenStreetMap"
        }
        for source in sources:
            if source["dataset"] != "OpenStreetMap" or source.get("property"):
                continue
            match = re.fullmatch(r"w(\d+)@(\d+)", source.get("record_id") or "")
            if not match:
                continue
            wid, version = map(int, match.groups())
            if wid not in graph.ways:
                continue
            if graph.versions[wid] != version:
                stale.add(wid)
                continue
            span = source.get("between") or (0, 1)
            matched.add(wid)
            props = candidate_tags(row, span)
            if wid in common:
                props = {k: v for k, v in props.items() if common[wid].get(k) == v}
            common[wid] = props
            # A route relation can cover only part of a merged Overture segment.
            # Re-check membership, relation revision and value in the newer PBF.
            for r in graph.routes.get(wid, ()):
                if f"r{r['relation']}@{r['version']}" not in relations:
                    continue
                if any(
                    covers(route, span) and all(route.get(k) == r.get(k) for k in ("network", "ref"))
                    for route in row.get("routes") or []
                ):
                    route_evidence[wid].add(r["relation"])

    enriched = set()
    for wid in matched - stale:
        tags = graph.ways[wid]["tags"]
        for key, value in common[wid].items():
            if key in tags or any(k.startswith(key + ":") for k in tags):
                continue
            if key == "width" and "est_width" in tags:
                # Overture normalizes OSM estimates into width_rules too. Keep
                # estimates separate from measured width and legal maxwidth.
                try:
                    if float(tags["est_width"]) == float(value):
                        graph.ways[wid]["overture"] = {"estimatedWidthMeters": float(value)}
                except ValueError:
                    pass
                continue
            if key == "name" and any(k in tags for k in ("noname", "official_name", "alt_name")):
                continue
            if key in ("bridge", "tunnel") and ("bridge" in tags or "tunnel" in tags):
                continue
            tags[key] = value
            changed[key] += 1
            enriched.add(wid)
        for r in graph.routes.get(wid, ()):
            if r["relation"] in route_evidence.get(wid, ()):
                r["verifiedByOverture"] = True
    return matched - stale, stale, enriched, changed


def attach_routes(graph, enriched, changes):
    """Keep concurrent routes and international numbers separate from domestic road IDs."""
    supplemental = Counter()
    for wid, routes in graph.routes.items():
        way = graph.ways[wid]
        tags = way["tags"]
        way["routes"] = routes
        if tags["highway"] in LINKS:
            continue
        for key, prefix in [("ref", r"[GSXY]\d{1,5}[A-Z]?"), ("int_ref", r"AH\d{1,4}")]:
            if key in tags or any(k.startswith(key + ":") for k in tags):
                continue
            refs = {r["ref"] for r in routes if re.fullmatch(prefix, r.get("ref", "")) and not r["role"]}
            if len(refs) != 1:
                continue
            ref = refs.pop()
            # The PBF can contain a more recent route revision than Overture.
            # Never guess a primary route on a section shared by several routes.
            tags[key] = ref
            if any(r.get("ref") == ref and r.get("verifiedByOverture") and not r["role"] for r in routes):
                changes[key] += 1
                enriched.add(wid)
            else:
                supplemental[key] += 1
    return dict(supplemental)


def attach_signs(graph):
    # A sign node is useful on its own. Propagate labels only to a unique outgoing
    # one-way ramp, never through the next split or to a parallel carriageway.
    nodes = {
        n: t for n, t in graph.node_tags.items() if n in graph.points and t.get("highway") == JUNCTION
    }
    outgoing = defaultdict(list)
    for way in graph.ways.values():
        t = way["tags"]
        if t["highway"] not in LINKS:
            continue
        ids = way["nodes"]
        direction = t.get("oneway")
        for i, n in enumerate(ids):
            if n not in nodes:
                continue
            if (i and direction not in ("1", "yes", "true")) or (i < len(ids) - 1 and direction != "-1"):
                outgoing[n].append((way, i))
    changes = Counter()
    for n, options in outgoing.items():
        if len(options) != 1:
            continue
        way, i = options[0]
        tags = way["tags"]
        direction = tags.get("oneway")
        if not (
            (direction in ("yes", "true", "1") and i == 0)
            or (direction == "-1" and i == len(way["nodes"]) - 1)
        ):
            continue
        node = nodes[n]
        if "junction:ref" not in tags and re.fullmatch(
            r"[A-Z]?\d{1,4}[A-Z]?", node.get("ref", ""), re.IGNORECASE
        ):
            tags["junction:ref"] = node["ref"]
            changes["junction:ref"] += 1
        label = node.get("destination") or node.get("exit_to")
        if label and not any(
            k
            in (
                "destination",
                "destination:zh",
                "destination:forward",
                "destination:backward",
                "destination:lanes",
            )
            for k in tags
        ):
            tags["destination"] = label
            changes["destination"] += 1
    return {
        "nodes": len(nodes),
        "numbered": sum(bool(t.get("ref")) for t in nodes.values()),
        "propagated": dict(changes),
    }


def apply_local_corrections(graph):
    # Preserve the checked-in eastbound section (aa2e6f4). Never transfer it
    # to an unrelated OSM revision or extend it past either intersection.
    wid = 571735087
    way = graph.ways.get(wid)
    eastbound = [10831504320, 8195855835, 5494116163, 5494110791, 11634020878, 5494110789, 11634020877]
    if (
        not way
        or way["tags"].get("name") != "软件园北街"
        or way["nodes"][-len(eastbound) :] != eastbound
        or len(way["nodes"]) <= len(eastbound)
        or graph.relations.get(wid)
        or "oneway" in way["tags"]
        or -wid in graph.ways
    ):
        raise ValueError("Review 软件园北街 geometry, direction or turn rules before applying aa2e6f4")
    cells = [key for key, ids in graph.tiles.items() if wid in ids]
    if cells != [(2325, 800)]:
        raise ValueError("Review 软件园北街 tile boundary")
    split = len(way["nodes"]) - len(eastbound)
    way["nodes"] = way["nodes"][: split + 1]
    graph.ways[-wid] = {**way, "nodes": eastbound, "id": -wid, "tags": dict(way["tags"], oneway="yes")}
    graph.tiles[cells[0]].add(-wid)


def build(pbf, segments, output):
    if output.exists():
        raise ValueError("Use a fresh output directory")
    with osmium.io.Reader(str(pbf)) as reader:
        stamp = reader.header().get("osmosis_replication_timestamp")
    if not stamp:
        raise ValueError("Missing OSM snapshot date")
    graph = Beijing()
    graph.apply_file(str(pbf), locations=True, idx="flex_mem")
    if graph.skipped_ways or len(graph.ways) < 150000:
        raise ValueError("Incomplete Beijing OSM extract")
    print("OSM", stamp, len(graph.ways), len(graph.points), flush=True)
    with pq.ParquetFile(segments) as source:
        meta = source.metadata.metadata
        release = meta[b"release"].decode()
        bbox = json.loads(meta[b"bbox"])
        if any(
            not (bbox[0] <= x <= bbox[2] and bbox[1] <= y <= bbox[3]) for x, y in graph.points.values()
        ):
            raise ValueError("Overture extract does not span the OSM road network")
        columns = [
            "sources",
            "names",
            "routes",
            "road_surface",
            "road_flags",
            "width_rules",
            "level_rules",
            "speed_limits",
        ]
        batches = source.iter_batches(batch_size=8192, columns=columns)
        matched, stale, enriched, changes = overlay(
            graph, (row for batch in batches for row in batch.to_pylist())
        )
        total = source.metadata.num_rows
    if len(matched) < 0.90 * len(graph.ways):
        raise ValueError("Review Overture coverage, revision skew or schema change")
    supplemental = attach_routes(graph, enriched, changes)
    signs = attach_signs(graph)
    verified = sum(any(r.get("verifiedByOverture") for r in rs) for rs in graph.routes.values())
    estimates = sum("estimatedWidthMeters" in way.get("overture", {}) for way in graph.ways.values())
    info = {
        "verifiedEstimatedWidths": estimates,
        "release": release,
        "window": bbox,
        "roadRows": total,
        "sourceSHA256": sha256(segments.read_bytes()).hexdigest(),
        "matchedWays": len(matched),
        "skippedVersionChanges": len(stale),
        "verifiedRouteWays": verified,
        "enrichedWays": len(enriched),
        "addedTags": dict(changes),
    }
    apply_local_corrections(graph)
    graph.write(
        output,
        {
            "source": "https://download.geofabrik.de/asia/china/beijing.html",
            "sourceSHA256": sha256(pbf.read_bytes()).hexdigest(),
            "oldestOSMBase": stamp,
            "latestOSMBase": stamp,
            "localCorrections": ["aa2e6f4"],
            "overture": info,
            "junctions": signs,
            "routeWays": len(graph.routes),
            "osmRouteTags": supplemental,
            "attribution": "© OpenStreetMap contributors, Overture Maps Foundation · ODbL 1.0",
        },
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path)
    parser.add_argument("segments", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build(args.pbf, args.segments, args.output)
