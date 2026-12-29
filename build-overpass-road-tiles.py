"""Legacy Sixth Ring Overpass exporter; use build-road-tiles.py for all Beijing.

This corridor snapshot must not replace the full Beijing bundled dataset.
"""
import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import gzip
import json
import math
from pathlib import Path
import re
import subprocess
import time

BOUNDS = (116.05, 39.65, 116.75, 40.22)
TILE_SIZE = 0.05
ROAD = r"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"
ENDPOINT = "https://maps.mail.ru/osm/tools/overpass/api/interpreter"


def sectors():
    west, south, east, north = BOUNDS
    for y in range(4):
        for x in range(4):
            yield (x, y), (south + (north - south) * y / 4, west + (east - west) * x / 4,
                           south + (north - south) * (y + 1) / 4, west + (east - west) * (x + 1) / 4)


def read_sector(path):
    data = json.loads(path.read_bytes())
    elements = data.get("elements")
    timestamp = data.get("osm3s", {}).get("timestamp_osm_base")
    if data.get("remark") or not timestamp or not elements or not any(e["type"] == "way" for e in elements):
        raise ValueError(f"Incomplete Overpass sector: {path.name} {data.get('remark', '')}")
    return elements, timestamp


def download(endpoint, cache, workers):
    cache.mkdir(parents=True, exist_ok=True)

    def download_sector(sector):
        (x, y), bounds = sector
        fetch_sector(cache / f"{x}-{y}.json", bounds)

    def fetch_sector(path, bounds, depth=0):
        if path.exists():
            return read_sector(path)
        temp = path.with_suffix(".part")
        bbox = ",".join(f"{n:.6f}" for n in bounds)
        query = f'''[out:json][timeout:80];
way["highway"~"{ROAD}"]({bbox})->.roads;
rel(bw.roads)["type"~"^restriction"]->.restrictions;
(.roads; .restrictions;);
(._; >>;);
out body qt;'''
        children = [path.with_name(f"{path.stem}-{i}.json") for i in range(2)]
        if all(child.exists() for child in children):
            elements, stamp = merge_sector(temp, [read_sector(child) for child in children])
            temp.replace(path)
            return elements, stamp
        print(f"Requesting {path.stem}", flush=True)
        result = subprocess.run(["curl", "-fsS", "--compressed", "--connect-timeout", "20",
                                 "--max-time", "170", "--get", "--data-urlencode", "data=" + query,
                                 "-o", str(temp), endpoint], capture_output=True, text=True)
        if result.returncode == 0:
            elements, stamp = read_sector(temp)
        elif depth < 2 and (result.returncode == 28 or "error: 504" in result.stderr):
            south, west, north, east = bounds
            if east - west >= north - south:
                middle = (west + east) / 2
                halves = [(south, west, north, middle), (south, middle, north, east)]
            else:
                middle = (south + north) / 2
                halves = [(south, west, middle, east), (middle, west, north, east)]
            elements, stamp = merge_sector(temp, [fetch_sector(child, half, depth + 1)
                                                  for child, half in zip(children, halves)])
        else:
            raise RuntimeError(f"{path.stem}: {result.stderr.strip()}")
        temp.replace(path)
        print(f"Downloaded {path.stem}: {len(elements)} records ({stamp})", flush=True)
        time.sleep(1)
        return elements, stamp

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(download_sector, sectors()))


def merge_sector(path, results):
    elements = list({(e["type"], e["id"]): e for rows, _ in results for e in rows}.values())
    stamp = min(t for _, t in results)
    path.write_text(json.dumps({"osm3s": {"timestamp_osm_base": stamp}, "elements": elements}),
                    encoding="utf-8")
    return elements, stamp


def tile(value):
    return math.floor(round(value / TILE_SIZE, 9))


def pack(cache, output, endpoint):
    records = {"node": {}, "way": {}, "relation": {}}
    timestamps = []
    for (x, y), _ in sectors():
        elements, stamp = read_sector(cache / f"{x}-{y}.json")
        timestamps.append(stamp)
        for entity in elements:
            records[entity["type"]][entity["id"]] = entity
    nodes = records["node"]
    tiles = defaultdict(set)
    restrictions = defaultdict(list)
    west, south, east, north = BOUNDS
    for item in records["relation"].values():
        if item.get("tags", {}).get("type", "").startswith("restriction"):
            for member in item.get("members", []):
                if member["type"] == "way":
                    restrictions[member["ref"]].append(item)
    for way_id, item in records["way"].items():
        if not re.fullmatch(ROAD, item.get("tags", {}).get("highway", "")):
            continue
        points = [nodes[node] for node in item["nodes"]]
        for a, b in zip(points, points[1:]):
            left, right = max(west, min(a["lon"], b["lon"])), min(east, max(a["lon"], b["lon"]))
            low, high = max(south, min(a["lat"], b["lat"])), min(north, max(a["lat"], b["lat"]))
            if left > right or low > high:
                continue
            for x in range(tile(left), tile(right) + 1):
                for y in range(tile(low), tile(high) + 1):
                    tiles[x, y].add(way_id)
    if not tiles or not restrictions:
        raise ValueError("Roads or turn restrictions are missing")
    output.mkdir(parents=True, exist_ok=False)
    keys = []
    packaged_nodes, packaged_ways, packaged_relations = set(), set(), set()
    for (x, y), ids in sorted(tiles.items()):
        key = f"{x}-{y}"
        keys.append(key)
        ways = [records["way"][i] for i in sorted(ids)]
        node_ids = {node for way in ways for node in way["nodes"]}
        relation_ids = {r["id"] for way_id in ids for r in restrictions.get(way_id, [])}
        points = []
        for node_id in sorted(node_ids):
            node = nodes[node_id]
            point = {k: node[k] for k in ("type", "id", "lat", "lon")}
            tags = {k: v for k, v in node.get("tags", {}).items()
                    if k == "barrier" or k.startswith(("access", "motorcar", "motor_vehicle", "vehicle"))}
            if node.get("tags", {}).get("highway") == "traffic_signals":
                tags["highway"] = "traffic_signals"
                if direction := node["tags"].get("traffic_signals:direction"):
                    tags["traffic_signals:direction"] = direction
            elif node.get("tags", {}).get("highway") == "motorway_junction":
                tags["highway"] = "motorway_junction"
                if number := node["tags"].get("ref"):
                    tags["ref"] = number
            if tags:
                point["tags"] = tags
            points.append(point)
        payload = {"elements": points + ways + [records["relation"][i] for i in sorted(relation_ids)]}
        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
        (output / f"{key}.json.gz").write_bytes(gzip.compress(encoded, compresslevel=6, mtime=0))
        packaged_nodes.update(node_ids)
        packaged_ways.update(ids)
        packaged_relations.update(relation_ids)
    manifest = {
        "tileSize": TILE_SIZE, "bounds": list(BOUNDS), "tiles": keys,
        "nodes": len(packaged_nodes), "ways": len(packaged_ways), "restrictions": len(packaged_relations),
        "source": endpoint, "oldestOSMBase": min(timestamps), "latestOSMBase": max(timestamps),
        "license": "ODbL-1.0",
    }
    (output / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    print(json.dumps(manifest | {"tiles": len(keys)}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", default=ENDPOINT)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--pack-only", action="store_true")
    parser.add_argument("--workers", type=int, default=2, choices=range(1, 5))
    args = parser.parse_args()
    if args.output.exists():
        parser.error("--output must be a new directory")
    if not args.pack_only:
        download(args.endpoint, args.cache, args.workers)
    pack(args.cache, args.output, args.endpoint)
