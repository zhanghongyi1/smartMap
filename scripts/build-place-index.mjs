// Usage: node scripts/build-place-index.mjs places.jsonl
import {readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {toGcj02} from '../local-road-router.mjs';

import {gunzipSync} from 'node:zlib';

// Use a nearby mapped road as a landmark, never as a street address.
const roads = new Map();
const read = file => readFileSync(new URL('../local-road-tiles/'+file,import.meta.url));
const cell = (x,y) => x*100000 + y;
for (const tile of JSON.parse(read('manifest.json')).tiles) {
  const {elements} = JSON.parse(gunzipSync(read(tile+'.json.gz')));
  const nodes = new Map(elements.filter(n=>n.type==='node').map(n=>[n.id,n]));
  for (const way of elements) {
    const name = way.tags?.['name:zh'] || way.tags?.name;
    if (way.type !== 'way' || !name || !way.tags.highway || way.tags.highway.startsWith('motorway')) continue;
    for (const id of way.nodes) {
      const n = nodes.get(id);
      if (!n) continue;
      const key = cell(Math.floor(n.lon*400),Math.floor(n.lat*500));
      if (!roads.has(key)) roads.set(key,new Map());
      roads.get(key).set(id,[name,n.lon,n.lat]);
    }
  }
}
function landmark(lon,lat) {
  let nearest = '', best = 200**2;
  for (let i=-1;i<=1;i++) for (let j=-1;j<=1;j++) {
    const group = roads.get(cell(Math.floor(lon*400)+i,Math.floor(lat*500)+j));
    if (!group) continue;
    for (const [name,x,y] of group.values()) {
      const d = ((x-lon)*85000)**2 + ((y-lat)*111195)**2;
      if (d<best) {best=d;nearest=name;}
    }
  }
  return nearest ? '近'+nearest : '';
}

const entries = new Map();
const rank = ['入口','车站','住宅区','学校','医疗','办公','停车场','休闲旅游','商店','餐饮','门牌','建筑','公交站','地点'];
for (const line of readFileSync(process.argv[2],'utf8').trim().split('\n')) {
  const [name,lon,lat,kind,address] = JSON.parse(line);
  if (!name || !rank.includes(kind)) continue;
  if (name.endsWith('检查站') && !name.includes('森林防火')) continue;
  // Collapse colocated platform, station and building labels.
  const key = [name,lon.toFixed(3),lat.toFixed(3)].join('|');
  const existing = entries.get(key);
  if (existing && rank.indexOf(existing[3]) <= rank.indexOf(kind)) {
    if (!existing[4] && address) existing[4] = address;
    continue;
  }
  const point = toGcj02({lon,lat});
  entries.set(key,[name,Math.round(point.longitude*1e5),Math.round(point.latitude*1e5),kind,address || existing?.[4] || '',lon,lat]);
}
const rows = [...entries.values()].sort((a,b)=>rank.indexOf(a[3])-rank.indexOf(b[3]) || a[1]-b[1]);
for (const row of rows) {
  if (!row[4]) row[4] = landmark(row[5],row[6]);
  row.length = 5;
}
const zip = execFileSync('python3',['-c',`
import sys, io, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf,'w') as archive:
    info = zipfile.ZipInfo('places.json',(2020,1,1,0,0,0))
    archive.writestr(info,sys.stdin.buffer.read(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
sys.stdout.buffer.write(buf.getvalue())
`],{input:JSON.stringify(rows),maxBuffer:5000000});
const output = '// © OpenStreetMap contributors, ODbL 1.0. See ROUTING.md.\nmodule.exports = "' + zip.toString('base64') + '";\n';
console.log(rows.length,Buffer.byteLength(output));
if (Buffer.byteLength(output)>1550000) throw Error('Search package would exceed its size limit');
writeFileSync(new URL('../miniprogram/search-data/places.js',import.meta.url),output);
