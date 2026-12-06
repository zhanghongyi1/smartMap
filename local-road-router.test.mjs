import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { planForIOS } from './ios-routing.mjs';
import { createPointReviewer, createRouteReplay } from './route-planner.mjs';
import { routeOnLocalRoads, toGcj02 } from './local-road-router.mjs';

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

test('recommends only tagged lanes carrying the selected route movement', () => {
  const build = tags => [way(11, [1, 2], tags), ...roads.slice(1)];
  const lanes = tags => routeOnLocalRoads([...nodes, ...build(tags)], [], origin, destination, options).junctions[0].lanes;
  const expected = [
    { directions: ['左转'], selected: false },
    { directions: ['直行', '右转'], selected: true },
    { directions: [], selected: false },
  ];
  assert.deepEqual(lanes({ oneway: 'yes', lanes: '3', 'turn:lanes': 'left|through;right|' }), expected);
  assert.deepEqual(lanes({ 'turn:lanes:forward': 'left|through;right|', 'turn:lanes:backward': 'right' }), expected);
  assert.equal(lanes({ lanes: '3', 'turn:lanes': 'left|through;right|' }), undefined);
  assert.equal(lanes({ oneway: 'yes', lanes: '2', 'turn:lanes': 'left|through;right|' }), undefined);
  assert.equal(lanes({ oneway: 'yes', 'turn:lanes': 'left|right' }), undefined);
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
  assert.equal(result.junctions[0].hasForwardBranch, false);
  const reverse = routeOnLocalRoads(data, [], destination, origin, options);
  assert.deepEqual(reverse.junctions[0].branches, [
    { direction: '直行', selected: true }, { direction: '右转', selected: false },
  ]);
  assert.deepEqual(reverse.trafficSignals, []);
});

test('distinguishes a right-hand through-road fork from a residential access road', () => {
  const start = node(101, 116);
  const split = node(102, 116.001);
  const left = node(103, 116.003, 40.001);
  const right = node(104, 116.003, 39.999);
  const makeRoad = (id, nodes, highway) => way(id, nodes, { highway, oneway: 'yes' });
  const incoming = makeRoad(110, [101, 102], 'primary');
  const outgoing = makeRoad(112, [102, 104], 'primary');
  const solve = leftClass => routeOnLocalRoads(
    [start, split, left, right, incoming, makeRoad(111, [102, 103], leftClass), outgoing],
    [], point(116), point(116.003, 39.999), options);
  assert.equal(solve('primary_link').junctions[0].fork, '走右侧分岔');
  assert.equal(solve('primary_link').junctions[0].hasForwardBranch, true);
  assert.equal(solve('primary_link').junctions[0].forkSide, 'right');
  assert.equal(solve('residential').junctions[0].fork, undefined);
});

test('derives service-road and ramp instructions from the chosen path at any location', () => {
  const junctionNodes = [
    node(201, 118.2, 31), node(202, 118.201, 31), node(203, 118.204, 31),
    node(204, 118.203, 31.0005), node(205, 118.206, 31.001),
  ];
  const makeRoad = (id, nodes, highway, name) => way(id, nodes, { highway, oneway: 'yes', name });
  const from = point(118.2, 31);
  const instructions = (roads, to) => routeOnLocalRoads([...junctionNodes, ...roads], [], from, to, options)
    .junctions.flatMap(junction => junction.connection ? [junction.connection] : []);

  for (const frontage of ['滨海大道辅路', '机场东路辅路']) {
    const local = [makeRoad(210, [201, 202, 203], 'primary', frontage)];
    const ramp = makeRoad(211, [202, 204], 'trunk_link', '');
    const through = makeRoad(212, [204, 205], 'trunk', '沿江快速路');
    const complete = [...local, ramp, through];

    assert.deepEqual(instructions(complete, point(118.204, 31)), [
      { direction: '保持在辅路', roadName: frontage },
    ]);
    assert.deepEqual(instructions(complete, point(118.206, 31.001)), [
      { direction: '驶入匝道', roadName: '' },
      { direction: '汇入主路', roadName: '沿江快速路' },
    ]);
    assert.deepEqual(instructions(local, point(118.204, 31)), []);
  }
});

test('keeps drivers on the G6 service road before the separate turn onto Longyu Ring Road', () => {
  const elements = new Map();
  for (const tile of ['2325-801', '2326-801']) {
    const data = gunzipSync(readFileSync(new URL(`./ios/Resources/local-road-tiles/${tile}.json.gz`, import.meta.url)));
    for (const element of JSON.parse(data).elements) elements.set(element.type + element.id, element);
  }
  const start = toGcj02(elements.get('node14022764847'));
  const end = toGcj02(elements.get('node12344603394'));
  const result = routeOnLocalRoads([...elements.values()], [], start, end, { alternativeCount: 1 });
  const choice = result.junctions.find(junction => junction.connection?.direction === '保持在辅路');
  assert.equal(choice?.connection.roadName, 'G6辅路');
  assert.ok(choice.branches.some(branch => !branch.selected && branch.direction === '匝道'));
  const { route } = result;
  const next = createRouteReplay(route.coordinates, route.roadNames).turns.find(turn => turn.direction === '右转');
  assert.ok(next.distance - choice.distance > 150);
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
