import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { planForIOS } from './ios-routing.mjs';
import { createPointReviewer } from './route-planner.mjs';
import { routeOnLocalRoads } from './local-road-router.mjs';

const point = (longitude, latitude = 40) => ({ longitude, latitude });
const node = (id, longitude, latitude = 40) => ({ type: 'node', id, ...point(longitude, latitude) });
const way = (id, nodes, tags = {}) => ({ type: 'way', id, nodes, tags: { highway: 'residential', ...tags } });
const options = { convert: value => point(value.longitude, value.latitude), snapLimitMeters: 5 };
const origin = point(116), destination = point(116.004);
const nodes = [node(1, 116), node(2, 116.001), node(3, 116.004),
  node(4, 116.001, 40.001), node(5, 116.004, 40.001)];
const roads = [way(11, [1, 2]), way(12, [2, 3]), way(13, [2, 4, 5, 3])];

test('uses named roads and follows mapped turn restrictions', () => {
  const restriction = { type: 'relation', tags: { type: 'restriction', restriction: 'no_straight_on' },
    members: [{ role: 'from', ref: 11, type: 'way' }, { role: 'via', ref: 2, type: 'node' },
      { role: 'to', ref: 12, type: 'way' }] };
  const result = routeOnLocalRoads([...nodes, ...roads, restriction], [], origin, destination, options);
  assert.deepEqual(result.route.coordinates, [origin, point(116.001), point(116.001, 40.001),
    point(116.004, 40.001), destination]);
});

test('uses a connected side street and excludes private shortcuts when a mapped edge hits a point', () => {
  const extra = way(14, [1, 3], { access: 'private' });
  const blockers = [{ id: 'road-point', ...point(116.002), tags: '西向东' }];
  const result = routeOnLocalRoads([...nodes, ...roads, extra], blockers, origin, destination, options);
  assert.equal(result.blockers.length, 0);
  assert.equal(result.route.coordinates.length, 5);
});

test('does not reverse a one-way street', () => {
  const data = [nodes[0], nodes[2], way(21, [1, 3], { oneway: 'yes' })];
  assert.equal(routeOnLocalRoads(data, [], destination, origin, options).reason, 'NO_CLEAR_CONNECTED_ROUTE');
  assert.ok(routeOnLocalRoads(data, [], origin, destination, options).route);
});

test('uses a farther connected road when the nearest destination road is isolated', () => {
  const publicEnd = point(116.002);
  const address = point(116.003);
  const data = [
    node(1, 116), node(2, 116.002), node(3, 116.0028, 40.0001), node(4, 116.0032, 40.0001),
    way(21, [1, 2]), way(22, [3, 4]), way(23, [2, 3], { access: 'private' }),
  ];
  const result = routeOnLocalRoads(data, [], origin, address, { ...options, snapLimitMeters: 180 });
  assert.deepEqual(result.route.coordinates.at(-1), publicEnd);
  assert.ok(result.destinationGapMeters > 80 && result.destinationGapMeters < 90);
  assert.deepEqual(result.blockers, []);
});

test('reports legal exits and approach-specific traffic signals along the chosen path', () => {
  const signal = { ...nodes[1], tags: { highway: 'traffic_signals', 'traffic_signals:direction': 'forward' } };
  const data = [nodes[0], signal, ...nodes.slice(2), ...roads];
  const result = routeOnLocalRoads(data, [], origin, destination, options);
  assert.deepEqual(result.junctions[0].branches, [
    { direction: '左转', selected: false }, { direction: '直行', selected: true },
  ]);
  assert.deepEqual(result.trafficSignals, [result.junctions[0].distance]);
  const reverse = routeOnLocalRoads(data, [], destination, origin, options);
  assert.deepEqual(reverse.junctions[0].branches, [
    { direction: '直行', selected: true }, { direction: '右转', selected: false },
  ]);
  assert.deepEqual(reverse.trafficSignals, []);
});

test('tile selection includes the corridor across both endpoint tiles and room for detours', async () => {
  const { roadTileKeys } = await import('./local-road-router.mjs');
  const manifest = { tileSize: .05, tiles: ['2320-800', '2321-800', '2322-800', '2323-800', '2322-802'] };
  assert.deepEqual(roadTileKeys(manifest, point(116.01, 40.01), point(116.11, 40.01), .01),
    ['2320-800', '2321-800', '2322-800']);
});

test('iOS retries an unreachable geocoded point only for a unique exact Tencent place match', async t => {
  const parking = '北京鹫峰国家森林公园东门停车场';
  const park = { lat: 40.056718, lng: 116.085213 };
  const lot = { lat: 40.066329, lng: 116.105452 };
  let placeResults = [{ title: '北京鹫峰国家森林公园', location: park }, { title: parking, location: lot }];
  let suggestions = 0;
  const assets = new Map();
  globalThis.__smartMapAsset = path => {
    if (path === './downloaded-road-network.json') return null;
    if (path === './cardududu-cameras.json') return readFileSync(new URL(path, import.meta.url), 'utf8');
    if (!assets.has(path)) {
      const url = new URL(path, new URL('./ios/Resources/', import.meta.url));
      const content = url.pathname.includes('/local-road-tiles/') && !url.pathname.endsWith('/manifest.json')
        ? gunzipSync(readFileSync(new URL(url.href + '.gz'))).toString() : readFileSync(url, 'utf8');
      assets.set(path, content);
    }
    return assets.get(path);
  };
  globalThis.__smartMapRequest = (address, complete) => {
    const url = new URL(address);
    if (url.pathname === '/ws/place/v1/suggestion') {
      suggestions++;
      complete(200, JSON.stringify({ status: 0, data: placeResults }), null);
    } else {
      assert.equal(url.searchParams.get('address'), parking);
      complete(200, JSON.stringify({ status: 0, result: { location: park } }), null);
    }
  };
  t.after(() => {
    delete globalThis.__smartMapAsset;
    delete globalThis.__smartMapRequest;
  });
  const input = { origin: parking, destination: '116.347724, 40.073533' };
  const result = await planForIOS(input, 'fixture');
  assert.equal(result.route.originName, parking);
  assert.equal(result.blockerCount, 0);
  assert.ok(result.originGapMeters < 10);
  assert.equal(suggestions, 1);

  placeResults = [...placeResults, { title: parking, location: { lat: 40.065791, lng: 116.10545 } }];
  await assert.rejects(planForIOS(input, 'fixture'), /起点距本地可接入道路约 525 米/);
  await assert.rejects(planForIOS({ ...input, origin: '116.085213, 40.056718' }, 'fixture'), /起点距本地可接入道路/);
  assert.equal(suggestions, 2);
});


test('default Lenovo to Longyue route uses original local anchors and turns off at Yuzhi West Road', async t => {
  globalThis.__smartMapAsset = path => {
    if (path === './downloaded-road-network.json') return null;
    if (path === './cardududu-cameras.json') return readFileSync(new URL(path, import.meta.url), 'utf8');
    const url = new URL(path, new URL('./ios/Resources/', import.meta.url));
    return path.endsWith('/manifest.json') ? readFileSync(url, 'utf8')
      : gunzipSync(readFileSync(new URL(url.href + '.gz'))).toString();
  };
  globalThis.__smartMapRequest = () => assert.fail('Known local addresses must not be geocoded again');
  t.after(() => {
    delete globalThis.__smartMapAsset;
    delete globalThis.__smartMapRequest;
  });
  const result = await planForIOS({ origin: '北京市联想全球总部', destination: '北京市龙跃苑四区' }, '');
  assert.equal(result.blockerCount, 0);
  assert.deepEqual(result.destinationCoordinate, point(116.347597, 40.073371));
  const coordinates = result.route.coordinates;
  // The Yuzhi West / Tongcheng junction must remain on the route.
  assert.ok(coordinates.some(p => Math.abs(p.longitude - 116.325725) < .00002
    && Math.abs(p.latitude - 40.071293) < .00002));
  // Review every segment, conservatively ignoring this camera's direction tag.
  assert.deepEqual(createPointReviewer([{ id: 'fengyayuan', longitude: 116.324476,
    latitude: 40.076664 }])(result.route), []);
});
