"""Merge a downloaded Overpass corridor into both web and iOS road tiles."""
import argparse
import gzip
import json
import math
from collections import defaultdict
from pathlib import Path


def extend(source, roots):
    snapshot = json.loads(source.read_bytes())
    if snapshot.get('remark') or not snapshot.get('osm3s', {}).get('timestamp_osm_base'):
        raise ValueError('Incomplete Overpass response')
    records = {(e['type'], e['id']): e for e in snapshot['elements']}
    nodes = {i: e for (kind, i), e in records.items() if kind == 'node'}
    restrictions = defaultdict(list)
    for (kind, _), e in records.items():
        if kind == 'relation':
            for m in e.get('members', []):
                if m['type'] == 'way': restrictions[m['ref']].append(e)
    tiles = defaultdict(dict)
    for (kind, i), w in records.items():
        if kind != 'way' or 'highway' not in w.get('tags', {}): continue
        ps = [nodes[n] for n in w['nodes']]
        keys = set()
        for a, b in zip(ps, ps[1:]):
            for x in range(math.floor(min(a['lon'], b['lon']) / .05), math.floor(max(a['lon'], b['lon']) / .05) + 1):
                for y in range(math.floor(min(a['lat'], b['lat']) / .05), math.floor(max(a['lat'], b['lat']) / .05) + 1):
                    keys.add(f'{x}-{y}')
        for key in keys:
            for e in ps + [w] + restrictions[i]: tiles[key][(e['type'], e['id'])] = e
    for root in roots:
        manifest = json.loads((root / 'manifest.json').read_bytes())
        compressed = True
        for key, additions in tiles.items():
            path = root / (key + ('.json.gz' if compressed else '.json'))
            existing = json.loads(gzip.decompress(path.read_bytes()) if compressed else path.read_bytes()) if path.exists() else {'elements': []}
            merged = {(e['type'], e['id']): e for e in existing['elements']}
            merged.update(additions)
            data = json.dumps({'elements': list(merged.values())}, ensure_ascii=False, separators=(',', ':')).encode()
            path.write_bytes(gzip.compress(data, mtime=0) if compressed else data)
        manifest['tiles'] = sorted(set(manifest['tiles']) | tiles.keys())
        w, s, e, n = manifest['bounds']
        manifest['bounds'] = [min(w, 115.95), min(s, 39.55), max(e, 116.23), max(n, 39.76)]
        manifest['doudianCorridor'] = {'bounds': [115.95, 39.55, 116.23, 39.76], 'osmBase': snapshot['osm3s']['timestamp_osm_base']}
        (root / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False))
        print(root, 'merged tiles:', len(tiles))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    args = parser.parse_args()
    extend(args.snapshot, [Path('local-road-tiles'), Path('ios/Resources/local-road-tiles')])
