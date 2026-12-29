import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { routeFromTileFiles, toGcj02, roadTileKeys } from './local-road-router.mjs';

const root = process.env.SMARTMAP_TILES_DIR ?? 'ios/Resources/local-road-tiles';
const manifest = JSON.parse(readFileSync(`${root}/manifest.json`));
const fetchTile = async path => ({ ok: true, json: async () => path.endsWith('manifest.json') ? manifest
  : JSON.parse(gunzipSync(readFileSync(`${root}/${path.split('/').at(-1)}.gz`))) });
const districts = [
  ['东城', 116.410, 39.925], ['西城', 116.360, 39.912],
  ['朝阳', 116.440, 39.921], ['海淀', 116.298, 39.959],
  ['丰台', 116.280, 39.855], ['石景山', 116.216, 39.906],
  ['门头沟', 116.096, 39.940], ['房山', 116.137, 39.742],
  ['通州', 116.650, 39.904], ['顺义', 116.648, 40.127],
  ['昌平', 116.225, 40.220], ['大兴', 116.334, 39.727],
  ['怀柔', 116.625, 40.316], ['平谷', 117.115, 40.140],
  ['密云', 116.838, 40.376], ['延庆', 115.975, 40.457],
  ['西部山区清水', 115.586, 39.943], ['北部山区喇叭沟门', 116.626, 40.936],
  ['东北古北口', 117.160, 40.691], ['南部榆垡', 116.298, 39.513],
];

for (const [name, longitude, latitude] of districts) {
  test(`bundled Beijing roads support local routing near ${name}`, async () => {
    const center = { longitude, latitude };
    const keys = roadTileKeys(manifest, center, center, .025);
    assert.ok(keys.length > 0, `${name}: no road tiles`);
    const elements = new Map();
    for (const key of keys) {
      const data = JSON.parse(gunzipSync(readFileSync(`${root}/${key}.json.gz`)));
      for (const element of data.elements) elements.set(`${element.type}:${element.id}`, element);
    }
    const candidates = [...elements.values()].filter(e => e.type === 'way'
      && /^(primary|secondary|tertiary|residential|unclassified)$/.test(e.tags?.highway)
      && !e.tags.access && !e.tags.motor_vehicle && !e.tags.motorcar && e.nodes.length >= 3)
      .map(way => {
        const a = elements.get(`node:${way.nodes[0]}`), b = elements.get(`node:${way.nodes.at(-1)}`);
        const gap = Math.hypot(a.lon - b.lon, a.lat - b.lat);
        return { a, b, gap, distance: Math.hypot(a.lon - longitude, a.lat - latitude) };
      }).filter(({ gap, distance }) => gap > .002 && gap < .03 && distance < .03)
      .sort((a, b) => a.distance - b.distance).slice(0, 12);
    let found;
    for (const { a, b } of candidates) {
      const result = await routeFromTileFiles([], toGcj02(a), toGcj02(b), { fetchTile });
      if (result.route && !result.blockers.length && result.originGapMeters < 30 && result.destinationGapMeters < 30) { found = result; break; }
    }
    assert.ok(found?.route, `${name}: no usable local route`);
    assert.ok(found.route.coordinates.length >= 2);
    assert.ok(found.originGapMeters < 30);
    assert.ok(found.destinationGapMeters < 30);
  });
}
