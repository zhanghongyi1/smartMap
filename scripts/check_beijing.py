"""Read every Beijing tile, including all duplicate records on tile boundaries."""

import argparse
import gzip
import hashlib
import json
from collections import Counter
from pathlib import Path


def require(ok, detail):
    if not ok:
        raise ValueError(detail)


def check(root, mirror=None):
    text = (root / "manifest.json").read_bytes()
    manifest = json.loads(text)
    keys = manifest["tiles"]
    expected = {key + ".json.gz" for key in keys} | {"manifest.json"}
    require(len(expected) == len(keys) + 1, "Duplicate tile key")
    for folder in [root] + ([mirror] if mirror else []):
        require(
            {p.name for p in folder.iterdir() if not p.name.startswith(".")} == expected,
            f"Missing or obsolete files in {folder}",
        )
        require((folder / "manifest.json").read_bytes() == text, "Manifests disagree")
    counts = Counter()
    ids = {"way": {}, "node": {}, "relation": {}}
    signals = {}
    w, s, e, n = manifest["bounds"]
    for key in keys:
        name = key + ".json.gz"
        raw = (root / name).read_bytes()
        if mirror:
            require((mirror / name).read_bytes() == raw, f"Mismatching tile {name}")
        blob = gzip.decompress(raw)
        require(0 < len(blob) < 20 * 1024 * 1024, f"Native decompression limit {name}")
        items = json.loads(blob)["elements"]
        nodes = {i["id"] for i in items if i["type"] == "node"}
        ways = {i["id"] for i in items if i["type"] == "way"}
        require(bool(ways), f"Empty road tile {name}")
        seen = set()
        for item in items:
            kind, ident = item["type"], item["id"]
            require((kind, ident) not in seen, f"Duplicate in {key}: {kind} {ident}")
            seen.add((kind, ident))
            if kind == "way":
                require(
                    len(item["nodes"]) >= 2 and nodes.issuperset(item["nodes"]),
                    f"Broken geometry {key}/{ident}",
                )
            elif kind == "relation":
                require(
                    any(m["type"] == "way" and m["ref"] in ways for m in item["members"]),
                    f"Orphan rule {ident}",
                )
            fingerprint = hashlib.blake2b(
                json.dumps(item, sort_keys=True).encode(), digest_size=16
            ).digest()
            if ident in ids[kind]:
                require(ids[kind][ident] == fingerprint, f"Conflict at seam {key}: {kind} {ident}")
                continue
            ids[kind][ident] = fingerprint
            tags = item.get("tags", {})
            h = tags.get("highway")
            if kind == "node":
                require(w <= item["lon"] <= e and s <= item["lat"] <= n, f"Bad bounds {ident}")
                if h == "traffic_signals":
                    signals[ident] = tags.get("traffic_signals:direction", "")
                if h == "motorway_junction":
                    counts["junctions"] += 1
                    counts["numbered"] += bool(tags.get("ref"))
            elif kind == "way":
                if "estimatedWidthMeters" in item.get("overture", {}):
                    require(
                        "width" not in tags
                        and float(tags["est_width"]) == item["overture"]["estimatedWidthMeters"],
                        f"Estimated width mismatch {ident}",
                    )
                    counts["verifiedEstimatedWidths"] += 1
                counts["routeWays"] += bool(item.get("routes"))
                counts["verifiedRouteWays"] += any(
                    r.get("verifiedByOverture") for r in item.get("routes", [])
                )
                if h in ("motorway_link", "trunk_link"):
                    counts["ramps"] += 1
                    for k in ("destination", "junction:ref", "lanes", "turn:lanes", "maxspeed"):
                        counts[k] += bool(tags.get(k))
    for kind, field in [("node", "nodes"), ("way", "ways"), ("relation", "restrictions")]:
        require(len(ids[kind]) == manifest[field], f"{field} count mismatch")
        counts[field] = len(ids[kind])
    require(
        sorted(signals.items()) == [tuple(row) for row in manifest["trafficSignals"]["nodes"]],
        "Stale signal index",
    )
    require(
        counts["junctions"] == manifest["junctions"]["nodes"]
        and counts["numbered"] == manifest["junctions"]["numbered"],
        "Exit counts disagree",
    )
    require(
        counts["verifiedRouteWays"] == manifest["overture"]["verifiedRouteWays"]
        and counts["routeWays"] == manifest["routeWays"],
        "Route evidence mismatch",
    )
    require(
        counts["verifiedEstimatedWidths"] == manifest["overture"]["verifiedEstimatedWidths"],
        "Estimate count mismatch",
    )
    require(manifest["skippedWaysMissingLocations"] == 0, "Missing coordinates")
    print(json.dumps(dict(counts, tiles=len(keys), signals=len(signals)), ensure_ascii=False))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("mirror", type=Path, nargs="?")
    args = p.parse_args()
    check(args.root, args.mirror)
