import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createPointReviewer, createRouteReplay } from './route-planner.mjs';
import { routeFromTileFiles, routeOnLocalRoads, toGcj02 } from './local-road-router.mjs';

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
  assert.deepEqual(lanes({ oneway: 'yes', 'turn:lanes': 'left|right' }), [
    { directions: ['左转'], selected: false },
    { directions: ['右转'], selected: false },
  ]);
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
    const data = gunzipSync(readFileSync(new URL(`./local-road-tiles/${tile}.json.gz`, import.meta.url)));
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

test('long trips search the wider tile corridor even if a local route exists', async () => {
  const a = { type:'node', id:1, lon:116.01, lat:40.01 };
  const b = { type:'node', id:2, lon:116.31, lat:40.01 };
  const c = { type:'node', id:3, lon:116.01, lat:40.09 };
  const d = { type:'node', id:4, lon:116.31, lat:40.09 };
  const local = { type:'way', id:10, nodes:[1,2], tags:{highway:'primary', maxspeed:'40', name:'普通路'} };
  const motorway = { type:'way', id:20, nodes:[1,3,4,2], tags:{highway:'motorway', maxspeed:'120', name:'测试高速'} };
  const manifest = { tileSize:.01, tiles:['11601-4001','11601-4009'], bounds:[116,40,116.4,40.1] };
  const requested = [];
  const fetchTile = async path => {
    requested.push(path);
    const data = path.endsWith('manifest.json') ? manifest
      : path.endsWith('11601-4001.json') ? {elements:[a,b,local]} : {elements:[c,d,motorway]};
    return {ok:true, json:async()=>data};
  };
  const result = await routeFromTileFiles([], toGcj02(a), toGcj02(b), {fetchTile});
  assert.ok(requested.some(path => path.endsWith('11601-4009.json')));
  assert.ok(result.route.roadNames.includes('测试高速'));
  assert.deepEqual(result.blockers, []);
});

const bundledCameras = JSON.parse(readFileSync(new URL('./cardududu-cameras.json', import.meta.url))).cameras;
const fetchBundledTile = async path => {
  const url = new URL(path, import.meta.url);
  const contents = path.endsWith('/manifest.json')
    ? readFileSync(url) : gunzipSync(readFileSync(new URL(url.href + '.gz')));
  return { ok: true, json: async () => JSON.parse(contents) };
};
const planBundledRoute = (origin, destination, alternativeCount = 1) =>
  routeFromTileFiles(bundledCameras, origin, destination, { fetchTile: fetchBundledTile, alternativeCount });

test('bundled corridor stays on the correct directed road under the interchange', async () => {
  const result = await planBundledRoute(point(116.277, 40.0438), point(116.3398, 40.0712), 2);
  assert.equal(result.blockers.length, 0);
  const coordinates = result.route.coordinates;
  assert.ok(coordinates.length > 100);
  assert.ok(result.route.roadNames.includes('龙域东一路'));
  assert.ok(result.route.roadNames.includes('育知西路'));
  // The original northbound shortcut is the opposite carriageway of a
  // southbound-only label. It cannot be used under the two-way policy.
  const blocked = ['143752495:1419137256:1419137261', '139502710:6114041200:13961570618'];
  assert.ok(result.alternatives.every(a=>blocked.every(k=>!a.route.directedEdges.includes(k))));
  for (const candidate of result.alternatives) {
    const used = new Set(candidate.route.directedEdges);
    assert.ok(candidate.route.bindings.every(b=>b.keys.every(key=>!used.has(key))));
    assert.ok(candidate.points.every(p=>!p.matched));
  }
  assert.deepEqual(createPointReviewer([{ id: 'fengyayuan', longitude: 116.324476,
    latitude: 40.076664 }])(result.route), []);
});

test('bundled road corridor supports a cross-city trip', async () => {
  const result = await planBundledRoute(point(116.08072, 39.62903), point(116.3398, 40.0712), 2);
  assert.equal(result.blockers.length, 0);
  assert.ok(result.originGapMeters < 20);
});

test('cross-city route avoids the affected directed sections without forcing the sixth ring', async () => {
  const start = point(116.277, 40.0438);
  const end = point(116.41455083257257, 39.513396348010154);
  const result = await planBundledRoute(start, end);
  assert.deepEqual(result.blockers, []);
  assert.ok(result.route.roadNames.includes('大兴机场高速'));
  assert.ok(result.route.bindings.length>0);
  const edges = new Set(result.route.directedEdges);
  assert.ok(result.route.bindings.every(b=>b.keys.every(k=>!edges.has(k))));
  assert.ok(result.points.every(p=>!p.matched));
  assert.ok(result.distanceMeters < 115000);
  assert.ok(result.durationSeconds < 165 * 60);
  const unchecked = await routeFromTileFiles([], start, end, { fetchTile: fetchBundledTile });
  assert.ok(unchecked.durationSeconds < result.durationSeconds);
  assert.ok(createPointReviewer(bundledCameras)(unchecked.route).length > 0);
});

test('reverse road corridor returns two ranked local routes', async () => {
  const result = await planBundledRoute(point(116.3398, 40.0712), point(116.2778, 40.0422), 2);
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(result.route, result.alternatives[0].route);
  assert.ok(result.alternatives.every(candidate => candidate.blockers.length === 0));
  assert.notDeepEqual(result.alternatives[0].route.coordinates, result.alternatives[1].route.coordinates);
  assert.ok(result.originGapMeters <= 240 && result.destinationGapMeters <= 240);
});

test('routes through a mapped right-turn slip lane when it beats the signalized turn', () => {
  const start = node(501, 116);
  const split = node(502, 116.001);
  const intersection = node(503, 116.0016);
  const bend = node(504, 116.00124, 39.99985);
  const merge = node(505, 116.0016, 39.9995);
  const end = node(506, 116.0016, 39.9985);
  const oneWay = { oneway: 'yes', maxspeed: '40' };
  const approach = way(510, [501, 502, 503], { ...oneWay, highway: 'primary' });
  const receiving = way(511, [503, 505, 506], { ...oneWay, highway: 'secondary' });
  const slip = way(512, [502, 504, 505], { ...oneWay, highway: 'primary_link', maxspeed: '20' });
  const solve = (signal, connector, restrictions = []) => routeOnLocalRoads([
    start, split, { ...intersection, tags: signal ? { highway: 'traffic_signals' } : {} },
    bend, merge, end, approach, receiving, connector, ...restrictions,
  ], [], point(start.longitude), point(end.longitude, end.latitude), options);
  const followsSlip = result => result.route.coordinates.some(p => p.latitude === bend.latitude);
  assert.equal(followsSlip(solve(false, slip)), false);
  const withSignal = solve(true, slip);
  assert.equal(followsSlip(withSignal), true);
  assert.deepEqual(withSignal.junctions.find(j => j.connection)?.connection,
    { direction: '走右转专用道', roadName: '' });
  assert.equal(withSignal.trafficSignals.length, 0);
  assert.equal(followsSlip(solve(true, { ...slip, tags: { ...slip.tags, access: 'private' } })), false);

  const noTurn = { type: 'relation', tags: { type: 'restriction', restriction: 'no_right_turn' },
    members: [{ type: 'way', ref: 510, role: 'from' }, { type: 'node', ref: 502, role: 'via' },
      { type: 'way', ref: 512, role: 'to' }] };
  assert.equal(followsSlip(solve(true, slip, [noTurn])), false);
});

test('reports a tagged exclusive right-turn lane on a shared road', () => {
  const data = [
    node(601, 116), node(602, 116.001), node(603, 116.001, 39.999),
    way(610, [601, 602], { oneway: 'yes', lanes: '2', 'turn:lanes': 'through|right' }),
    way(611, [602, 603], { oneway: 'yes' }),
  ];
  const result = routeOnLocalRoads(data, [], point(116), point(116.001, 39.999), options);
  assert.equal(result.junctions[0].connection.direction, '走右转专用道');
  assert.deepEqual(result.junctions[0].lanes.map(lane => lane.selected), [false, true]);
});

test('reports directional lane counts without guessing from a two-way total', () => {
  const data = [
    node(701, 116), node(702, 116.001), node(703, 116.002), node(704, 116.001, 40.001),
    way(710, [701, 702], { lanes: '5', 'lanes:forward': '3', 'lanes:backward': '2' }),
    way(711, [702, 703], { lanes: '4' }),
    way(712, [702, 704]),
  ];
  const from = point(116), to = point(116.002);
  const forward = routeOnLocalRoads(data, [], from, to, options);
  const reverse = routeOnLocalRoads(data, [], to, from, options);
  assert.deepEqual(forward.route.roadLaneCounts, [undefined, 3, undefined]);
  assert.deepEqual(reverse.route.roadLaneCounts, [undefined, undefined, 2]);
  assert.equal(forward.junctions[0].laneCount, 3);
  assert.equal(forward.junctions[0].lanes, undefined);
});

test('preserves every mapped turn direction, lane order, and unknown markings', () => {
  const result = routeOnLocalRoads([...nodes,
    way(11, [1, 2], { oneway: 'yes', lanes: '10',
      'turn:lanes': 'sharp_left;left|slight_left;through|through;slight_right|right;sharp_right|reverse|merge_to_left;slide_left|merge_to_right;slide_right|next_right|none|custom_value' }),
    ...roads.slice(1),
  ], [], origin, destination, options);
  const lanes = result.junctions[0].lanes;
  assert.deepEqual(lanes.map(lane => lane.directions), [
    ['左后转', '左转'], ['偏左转', '直行'], ['直行', '偏右转'], ['右转', '右后转'], ['掉头'],
    ['向左并道', '向左移'], ['向右并道', '向右移'], ['下个路口右转'], [], ['方向未知'],
  ]);
  assert.deepEqual(lanes.flatMap((lane, index) => lane.selected ? [index + 1] : []), [2, 3]);
});

test('distinguishes a marked slight right lane from the straight lanes', () => {
  const data = [node(801, 116), node(802, 116.001), node(803, 116.003), node(804, 116.003, 39.99935),
    way(810, [801, 802], { oneway: 'yes', 'turn:lanes': 'through|slight_right' }),
    way(811, [802, 803]), way(812, [802, 804]),
  ];
  const result = routeOnLocalRoads(data, [], point(116), point(116.003, 39.99935), options);
  assert.deepEqual(result.junctions[0].lanes.map(lane => lane.selected), [false, true]);
});

test('keeps marked merging lanes visible at a single continuation', () => {
  const data = [...nodes.slice(0, 3),
    way(11, [1, 2], { oneway: 'yes', 'turn:lanes': 'none|merge_to_left' }), roads[1],
  ];
  const result = routeOnLocalRoads(data, [], origin, destination, options);
  assert.deepEqual(result.junctions[0].lanes, [
    { directions: [], selected: false }, { directions: ['向左并道'], selected: false },
  ]);
});

test('built-in 软件园北街 data only allows eastbound travel from 旺科东路 to 东北旺西路', () => {
  const { elements } = JSON.parse(gunzipSync(readFileSync(new URL('./local-road-tiles/2325-800.json.gz', import.meta.url))));
  const street = elements.filter(element => element.type === 'way' && element.tags?.name === '软件园北街');
  const nodeIDs = new Set(street.flatMap(element => element.nodes));
  const nodes = elements.filter(element => element.type === 'node' && nodeIDs.has(element.id));
  const at = id => toGcj02(nodes.find(node => node.id === id));
  const west = at(10831504320), east = at(11634020877), outside = at(5494110788);
  const route = (from, to) => routeOnLocalRoads([...nodes, ...street], [], from, to, { snapLimitMeters: 5 }).route;
  assert.ok(route(west, east));
  assert.ok(!route(east, west));
  assert.ok(route(west, outside));
});
