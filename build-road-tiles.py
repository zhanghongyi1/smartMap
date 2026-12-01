"""Extract independently loadable driving-road tiles from an OSM PBF file."""
import argparse
from collections import defaultdict
import gzip
import json
import math
from pathlib import Path
import re

import osmium

TILE_SIZE = 0.05
BOUNDS = (115.88, 39.64, 116.88, 40.30)
ROAD = re.compile(r"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$")


def tile(value):
    return math.floor(value / TILE_SIZE)


class RoadExtract(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.node_tags = {}
        self.points = {}
        self.ways = {}
        self.relations = defaultdict(list)
        self.tiles = defaultdict(set)

    def node(self, node):
        if node.tags and (node.tags.get("barrier") or any(
            key.startswith(("access", "motorcar", "motor_vehicle", "vehicle")) for key, _ in node.tags
        )):
            self.node_tags[node.id] = dict(node.tags)

    def way(self, way):
        if not ROAD.fullmatch(way.tags.get("highway", "")):
            return
        coordinates = []
        for node in way.nodes:
            if not node.location.valid():
                return
            coordinates.append((node.ref, node.location.lon, node.location.lat))
        touched = set()
        for (_, ax, ay), (_, bx, by) in zip(coordinates, coordinates[1:]):
            west, east = max(BOUNDS[0], min(ax, bx)), min(BOUNDS[2], max(ax, bx))
            south, north = max(BOUNDS[1], min(ay, by)), min(BOUNDS[3], max(ay, by))
            if west > east or south > north:
                continue
            for x in range(tile(west), tile(east) + 1):
                for y in range(tile(south), tile(north) + 1):
                    touched.add((x, y))
        if not touched:
            return
        for node_id, lon, lat in coordinates:
            self.points[node_id] = (lon, lat)
        self.ways[way.id] = {
            "type": "way", "id": way.id, "nodes": [item[0] for item in coordinates], "tags": dict(way.tags),
        }
        for key in touched:
            self.tiles[key].add(way.id)

    def relation(self, relation):
        if not relation.tags.get("type", "").startswith("restriction"):
            return
        members = [{"type": {"w": "way", "n": "node", "r": "relation"}[m.type],
                    "ref": m.ref, "role": m.role} for m in relation.members]
        record = {"type": "relation", "id": relation.id, "tags": dict(relation.tags), "members": members}
        for member in members:
            if member["type"] == "way" and member["ref"] in self.ways:
                self.relations[member["ref"]].append(record)

    def write(self, output):
        output.mkdir(parents=True, exist_ok=True)
        keys = []
        for (x, y), way_ids in sorted(self.tiles.items()):
            key = f"{x}-{y}"
            keys.append(key)
            ways = [self.ways[way_id] for way_id in sorted(way_ids)]
            point_ids = {node for way in ways for node in way["nodes"]}
            points = []
            for node_id in sorted(point_ids):
                lon, lat = self.points[node_id]
                record = {"type": "node", "id": node_id, "lon": lon, "lat": lat}
                if node_id in self.node_tags:
                    record["tags"] = self.node_tags[node_id]
                points.append(record)
            relations = {r["id"]: r for way_id in way_ids for r in self.relations.get(way_id, [])}
            with gzip.open(output / f"{key}.json.gz", "wt", encoding="utf-8", compresslevel=6) as stream:
                json.dump({"elements": points + ways + list(relations.values())}, stream,
                          ensure_ascii=False, separators=(",", ":"))
        manifest = {"tileSize": TILE_SIZE, "bounds": list(BOUNDS), "tiles": keys,
                    "nodes": len(self.points), "ways": len(self.ways)}
        (output / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        print(json.dumps(manifest | {"tiles": len(keys)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    handler = RoadExtract()
    handler.apply_file(args.pbf, locations=True, idx="flex_mem")
    handler.write(args.output)
