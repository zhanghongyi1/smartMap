"""Build reproducible, bundled road subpackages; no runtime data server."""
import base64,gzip,json,re,zipfile,io,shutil
from pathlib import Path
root=Path(__file__).resolve().parents[1];out=root/'miniprogram';dest=out/'road-data'
if dest.exists():shutil.rmtree(dest)
dest.mkdir()
manifest=json.loads((root/'local-road-tiles/manifest.json').read_text())
groups=[];entries=[];size=0;index={};raw_size=0
def encode_elements(elements):
    """Store common nodes as integer deltas, retaining all original fields."""
    rows = []
    previous_id = previous_lat = previous_lon = 0
    for element in elements:
        if element['type'] == 'node' and element.keys() == {'type', 'id', 'lat', 'lon'}:
            lat = round(element['lat'] * 10_000_000)
            lon = round(element['lon'] * 10_000_000)
            if lat / 10_000_000 == element['lat'] and lon / 10_000_000 == element['lon']:
                node_id = element['id']
                rows.append([node_id - previous_id, lat - previous_lat, lon - previous_lon])
                previous_id, previous_lat, previous_lon = node_id, lat, lon
                continue
        rows.append(element)
    return json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()

for key in manifest['tiles']:
 raw=gzip.decompress((root/f'local-road-tiles/{key}.json.gz').read_bytes());raw_size+=len(raw)
 packed = encode_elements(json.loads(raw)['elements'])
 buf=io.BytesIO()
 with zipfile.ZipFile(buf,'w') as archive:
  info=zipfile.ZipInfo(key+'.json',(2020,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED
  archive.writestr(info, packed, compresslevel=9)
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
for name in ['route-planner','local-road-router']:
 s=(root/f'{name}.mjs').read_text();names=re.findall(r'^export (?:async )?(?:function|class|const) (\w+)',s,re.M)
 s=s.replace("import { createPointReviewer } from './route-planner.mjs';","const { createPointReviewer } = require('./route-planner');")
 s=re.sub(r'^export ', '',s,flags=re.M)
 # Array.at is unavailable on some supported WeChat JS engines.
 s=re.sub(r'(\b\w+)\.at\(-1\)',r'\1[\1.length - 1]',s)
 (engine/f'{name}.js').write_text(s+'\nmodule.exports = { '+', '.join(names)+' };\n')
(utils/'road-manifest.js').write_text('module.exports='+json.dumps(manifest,ensure_ascii=False,separators=(',',':'))+';\n')
(utils/'road-index.js').write_text('module.exports='+json.dumps(index,separators=(',',':'))+';\n')
cameras=json.loads((root/'cardududu-cameras.json').read_text())['cameras']
(utils/'cameras.js').write_text('module.exports='+json.dumps([{k:c[k] for k in ['id','name','longitude','latitude','tags','sourceCategory'] if k in c} for c in cameras],ensure_ascii=False,separators=(',',':'))+';\n')
app=json.loads((out/'app.json').read_text());app['subPackages']=[{'root':f'road-data/p{n}','name':f'roads{n}','pages':['index']} for n in range(len(groups))] + [package for package in app.get('subPackages', []) if not package['root'].startswith('road-data/')];(out/'app.json').write_text(json.dumps(app,ensure_ascii=False,indent=2)+'\n')
total=sum(p.stat().st_size for p in out.rglob('*') if p.is_file());print(json.dumps({'packages':len(groups),'totalBytes':total,'rawTileBytes':raw_size,'tiles':len(index)},indent=2))
if total>=30*1024*1024:raise RuntimeError('Total package exceeds 30 MiB')

main_bytes=sum(p.stat().st_size for p in out.rglob("*") if p.is_file() and not any((out / package['root']) in p.parents for package in app['subPackages']))
if main_bytes>=2*1024*1024:raise RuntimeError("Main package exceeds 2 MiB")
