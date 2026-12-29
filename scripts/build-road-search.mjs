// Same road and address selection as smart-app, written to the native offline index.
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { toGcj02 } from '../local-road-router.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
const manifest = JSON.parse(read('local-road-tiles/manifest.json'));
const drivable = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/;
const roads = new Map();
const places = new Map();

for (const tile of manifest.tiles) {
  const {elements} = JSON.parse(gunzipSync(read(`local-road-tiles/${tile}.json.gz`)));
  const nodes = new Map(elements.filter(element => element.type === 'node').map(node => [node.id, node]));
  for (const node of nodes.values()) {
    const tags = node.tags || {};
    const street = tags['addr:street'] || tags['addr:place'];
    const number = tags['addr:housenumber'];
    const locality = [tags['addr:city'], tags['addr:district'], tags['addr:suburb']]
      .filter(Boolean).filter((part, index, parts) => parts.indexOf(part) === index).join('');
    const address = street ? locality + street + (number || '') : locality;
    const entrance = tags.entrance && tags.entrance !== 'no' || ['gate', 'entrance'].includes(tags.barrier);
    const name = (tags['name:zh'] || tags.name || (street && number ? street + number : '')).trim();
    if (!name || (!entrance && !number)) continue;
    const point = toGcj02(node);
    places.set(node.id, [name, Number(point.longitude.toFixed(6)), Number(point.latitude.toFixed(6)),
      entrance ? '入口' : '门牌', address]);
  }
  for (const way of elements) {
    if (way.type !== 'way' || !drivable.test(way.tags?.highway)) continue;
    const name = (way.tags['name:zh'] || way.tags.name || '').trim();
    if (!name) continue;
    const privateAccess = ['motorcar', 'motor_vehicle', 'vehicle', 'access']
      .map(key => way.tags[key]).find(Boolean);
    if (['no', 'private', 'customers', 'destination'].includes(privateAccess)) continue;
    const middle = Math.floor((way.nodes.length - 1) / 2);
    const start = nodes.get(way.nodes[middle]);
    const end = nodes.get(way.nodes[middle + 1]);
    if (!start || !end) continue;
    const point = toGcj02({lat:(start.lat + end.lat) / 2, lon:(start.lon + end.lon) / 2});
    const key = [name, Math.floor(point.longitude / 0.08), Math.floor(point.latitude / 0.08)].join('|');
    if ((roads.get(key)?.length ?? 0) >= way.nodes.length) continue;
    roads.set(key, {name, point, length:way.nodes.length});
  }
}

const entries = [...roads.values()].map(({name, point}) =>
  [name, Number(point.longitude.toFixed(6)), Number(point.latitude.toFixed(6))]);
entries.push(...places.values());
writeFileSync(new URL('shared/roads.json.gz',root),gzipSync(JSON.stringify(entries),{level:9}));
console.log(`Indexed ${roads.size} road locations and ${places.size} named entrances or addresses`);
