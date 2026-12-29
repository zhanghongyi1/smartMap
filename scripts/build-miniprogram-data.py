"""Build reproducible, bundled road subpackages; no runtime data server."""
import base64,gzip,json,zipfile,io,shutil
from pathlib import Path
root=Path(__file__).resolve().parents[1];out=root/'miniprogram';dest=out/'road-data'
if dest.exists():shutil.rmtree(dest)
dest.mkdir()
manifest=json.loads((root/'local-road-tiles/manifest.json').read_text())
groups=[];entries=[];size=0;index={};raw_size=0
def encode_elements(elements):
    """Encode common road records as varints, retaining uncommon records verbatim."""
    records = bytearray()
    fallback = []
    tag_ids = {}
    tags = []
    node_ids, positions = bytearray(), bytearray()

    def tag_index(tag):
        key = json.dumps(tag, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
        if key not in tag_ids:
            tag_ids[key] = len(tags)
            tags.append(tag)
        return tag_ids[key]
    node_indexes = {element['id']: index for index, element in enumerate(
        item for item in elements if item['type'] == 'node'
    )}
    previous_id = previous_lat = previous_lon = previous_way_id = 0

    def unsigned(value, target=records):
        while value >= 128:
            target.append((value & 127) | 128)
            value >>= 7
        target.append(value)

    def delta(value, target=records):
        unsigned(value * 2 if value >= 0 else -value * 2 - 1, target)

    for element in elements:
        if element['type'] == 'node' and element.keys() <= {'type', 'id', 'lat', 'lon', 'tags'}:
            lat = round(element['lat'] * 10_000_000)
            lon = round(element['lon'] * 10_000_000)
            if lat / 10_000_000 == element['lat'] and lon / 10_000_000 == element['lon']:
                node_id = element['id']
                records.append(3 if 'tags' in element else 0)
                if 'tags' in element:
                    unsigned(tag_index(element['tags']))
                delta(node_id - previous_id, node_ids)
                delta(lat - previous_lat, positions)
                delta(lon - previous_lon, positions)
                previous_id, previous_lat, previous_lon = node_id, lat, lon
                continue
        if element['type'] == 'way' and {'type', 'id', 'nodes', 'tags'} <= element.keys():
            nodes = element['nodes']
            if all(node in node_indexes for node in nodes):
                extra = {k: v for k, v in element.items() if k not in ('type','id','nodes','tags')}
                records.append(4 if extra else 1)
                delta(element['id'] - previous_way_id)
                previous_way_id = element['id']
                unsigned(tag_index(element['tags']))
                if extra:
                    unsigned(tag_index(extra))
                unsigned(len(nodes))
                previous_node = 0
                for node in nodes:
                    node_index = node_indexes[node]
                    delta(node_index - previous_node)
                    previous_node = node_index
                continue
        records.append(2)
        fallback.append(element)
    # Separate streams let DEFLATE compress runs of consecutive IDs and node types.
    metadata = json.dumps([tags, fallback, len(records), len(node_ids)], ensure_ascii=False, separators=(',', ':')).encode()
    return records + node_ids + positions, metadata

for key in manifest['tiles']:
 raw=gzip.decompress((root/f'local-road-tiles/{key}.json.gz').read_bytes());raw_size+=len(raw)
 records, metadata = encode_elements(json.loads(raw)['elements'])
 buf=io.BytesIO()
 with zipfile.ZipFile(buf,'w') as archive:
  for name, contents in [(key+'.bin', records), (key+'.json', metadata)]:
   info=zipfile.ZipInfo(name,(2020,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED
   archive.writestr(info, contents, compresslevel=9)
 data=base64.b64encode(buf.getvalue()).decode('ascii')
 entry_size=len(data)+len(key)+8
 if size+entry_size>1800000 and entries:groups.append(entries);entries=[];size=0
 entries.append((key,data));size+=entry_size
if entries:groups.append(entries)
for n,entries in enumerate(groups):
 folder=dest/f'p{n}';folder.mkdir()
 for key,_ in entries:index[key]=n
 (folder/'tiles.js').write_text('module.exports = '+json.dumps(dict(entries),separators=(',',':'))+';\n')
 (folder/'index.js').write_text('Page({});\n');(folder/'index.wxml').write_text('<view>路网数据</view>');(folder/'index.json').write_text('{}')
utils=out/'utils';engine=out/'engine';engine.mkdir(exist_ok=True)
# The mini-program compiler must see literal paths for asynchronous dependencies.
loaders = [
    f"  () => require.async('../road-data/p{n}/tiles.js')," for n in range(len(groups))
]
(utils/'road-loaders.js').write_text(
    'module.exports = [\n' + '\n'.join(loaders) + '\n];\n'
)
from build_engine import build_engine
build_engine(root)
from build_planning_metadata import build_metadata
build_metadata(root)
# Packages are contiguous runs of manifest tiles. Avoid shipping each key twice.
(utils/'road-index.js').write_text(
    "// Generated by scripts/build-miniprogram-data.py\n"
    "const {tiles} = require('./road-manifest');\n"
    "const sizes = " + json.dumps([len(group) for group in groups]) + ";\n"
    "let start = 0;\n"
    "sizes.forEach((size, pack) => {\n"
    "  for (let i=0; i<size; i++) module.exports[tiles[start++]] = pack;\n"
    "});\n"
)
app_path = out/'app.json'
app = json.loads(app_path.read_text())
packages = [{'root':f'road-data/p{n}','name':f'roads{n}','pages':['index']} for n in range(len(groups))]
packages += [package for package in app.get('subpackages', []) if not package['root'].startswith('road-data/')]
if packages != app.get('subpackages'):
    app['subpackages'] = packages
    app_path.write_text(json.dumps(app,ensure_ascii=False,indent=2)+'\n')
total=sum(p.stat().st_size for p in out.rglob('*') if p.is_file());print(json.dumps({'packages':len(groups),'totalBytes':total,'rawTileBytes':raw_size,'tiles':len(index)},indent=2))
if total>=20_000_000:raise RuntimeError('Total source package exceeds the 20 MB device-debug limit')

main_bytes=sum(p.stat().st_size for p in out.rglob("*") if p.is_file() and not any((out / package['root']) in p.parents for package in app['subpackages']))
print('Main package bytes:',main_bytes)
if main_bytes>=2*1024*1024:raise RuntimeError("Main package must stay below 2 MiB")
