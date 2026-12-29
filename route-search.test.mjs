import test from 'node:test';
import assert from 'node:assert/strict';
import { routeOnLocalRoads } from './local-road-router.mjs';
import { createPointReviewer } from './route-planner.mjs';

test('branching search minimizes travel time and road changes across a directed grid', () => {
  const width = 45, height = 35, elements = [], costs = new Map();
  const id = (x, y) => y * width + x + 1;
  const point = (x, y) => ({ latitude: 40 + y * .001, longitude: 116 + x * .001 });
  let wayID = 100000;
  const meters = (a, b) => 111195 * Math.hypot(a.latitude - b.latitude,
    (a.longitude - b.longitude) * Math.cos((a.latitude + b.latitude) * Math.PI / 360));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    elements.push({ type: 'node', id: id(x, y), ...point(x, y) });
    for (const [nx, ny] of [[x + 1, y], [x, y + 1]]) {
      if (nx >= width || ny >= height) continue;
      const speed = 20 + ((x * 17 + y * 13 + nx * 7) % 6) * 10;
      elements.push({ type: 'way', id: wayID++, nodes: [id(x, y), id(nx, ny)],
        tags: { highway: 'residential', oneway: 'yes', maxspeed: String(speed) } });
      costs.set(`${id(x, y)}:${id(nx, ny)}`, meters(point(x, y), point(nx, ny)) / speed * 3.6);
    }
  }
  // Independent dynamic-programming solution: every legal move goes east/north.
  const expected = new Map([[id(0, 0), 0]]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!x && !y) continue;
    const target = id(x, y);
    expected.set(target, Math.min(...[[x - 1, y], [x, y - 1]]
      .filter(([px, py]) => px >= 0 && py >= 0)
      .map(([px, py]) => expected.get(id(px, py)) + costs.get(`${id(px, py)}:${target}`))));
  }
  const result = routeOnLocalRoads(elements, [], point(0, 0), point(width - 1, height - 1), {
    convert: node => node, snapLimitMeters: 5,
  });
  assert.ok(result.route);
  const optimalSeconds = expected.get(id(width - 1, height - 1)) + 2 * (width + height - 3);
  assert.ok(Math.abs(result.durationSeconds - optimalSeconds) < 1e-7);
  assert.equal(result.route.coordinates.length, width + height - 1);
  assert.deepEqual(result.blockers, []);
});

test('fast blocker check covers both directions and ignores distant roads', () => {
  const camera = { id: 'camera', longitude: 116.001, latitude: 40, name: '测试路', tags: '西向东' };
  const review = createPointReviewer([camera]);
  const east = { coordinates: [{ longitude: 116, latitude: 40 }, { longitude: 116.002, latitude: 40 }],
    roadNames: ['', '测试路'], roadClasses: ['unknown', 'unknown'] };
  assert.equal(review.hasBlocker(east), true);
  assert.equal(review(east).length, 1);
  const west = { ...east, coordinates: [...east.coordinates].reverse() };
  assert.equal(review.hasBlocker(west), true);
  assert.equal(review(west).length, 1);
  const far = { ...east, coordinates: east.coordinates.map(p => ({ ...p, latitude: 40.01 })) };
  assert.equal(review.hasBlocker(far), false);
  assert.deepEqual(review(far), []);
});

test('search retains a faster detour that initially travels away from the destination', () => {
  const start = { latitude: 40, longitude: 116 };
  const end = { latitude: 40, longitude: 116.01 };
  const nodes = [start, { latitude: 40.02, longitude: 116 },
    { latitude: 40.02, longitude: 116.01 }, end]
    .map((point, index) => ({ type: 'node', id: index + 1, ...point }));
  const elements = [...nodes,
    { type: 'way', id: 10, nodes: [1, 4], tags: { highway: 'residential', maxspeed: '5' } },
    { type: 'way', id: 20, nodes: [1, 2, 3, 4], tags: { highway: 'primary', maxspeed: '100' } }];
  const result = routeOnLocalRoads(elements, [], start, end, { convert: node => node, snapLimitMeters: 5 });
  assert.deepEqual(result.route.coordinates, nodes.map(({ latitude, longitude }) => ({ latitude, longitude })));
  assert.ok(result.durationSeconds < 220);
});

test('long trips rank by ETA even when a slower motorway detour is available', () => {
  const build = (length, offset) => {
    const points = [
      { latitude: 40, longitude: 116 },
      { latitude: 40 + offset, longitude: 116 },
      { latitude: 40 + offset, longitude: 116 + length },
      { latitude: 40, longitude: 116 + length },
    ];
    const nodes = points.map((point, index) => ({ type: 'node', id: index + 1, ...point }));
    return { points, elements: [...nodes,
      { type: 'way', id: 10, nodes: [1, 4], tags: { highway: 'primary', maxspeed: '80', name: '普通路' } },
      { type: 'way', id: 20, nodes: [1, 2, 3, 4], tags: { highway: 'motorway', maxspeed: '80', name: '测试高速' } }] };
  };
  const solve = (fixture, cameras = [], extra = {}) => routeOnLocalRoads(fixture.elements, cameras,
    fixture.points[0], fixture.points[3], { convert: node => node, snapLimitMeters: 5, ...extra });
  const long = build(.3, .015);
  const result = solve(long, [], { alternativeCount: 2 });
  assert.deepEqual(result.route.coordinates, [long.points[0], long.points[3]]);
  assert.deepEqual(result.alternatives[0].route, result.route);
  assert.deepEqual(result.alternatives[1].route.coordinates, long.points);
  assert.ok(result.durationSeconds < result.alternatives[1].durationSeconds);
  assert.ok(result.alternatives[1].durationSeconds <= result.durationSeconds * 1.3);
  assert.ok(Math.abs(result.durationSeconds - result.distanceMeters / 80 * 3.6) < 1e-7);
  assert.deepEqual(solve(long).route.coordinates, result.route.coordinates);
  const fast = build(.3, .015);
  fast.elements.at(-1).tags.maxspeed = '110';
  assert.deepEqual(solve(fast).route.coordinates, fast.points);
  assert.deepEqual(solve(fast, [], {alternativeCount:2}).route.coordinates, fast.points);

  const short = build(.1, .005);
  assert.deepEqual(solve(short).route.coordinates, [short.points[0], short.points[3]]);
  const excessive = build(.3, .04);
  assert.deepEqual(solve(excessive).route.coordinates, [excessive.points[0], excessive.points[3]]);
  const slow = build(.3, .015);
  slow.elements.at(-1).tags.maxspeed = '65';
  assert.deepEqual(solve(slow).route.coordinates, [slow.points[0], slow.points[3]]);
  const camera = { id: 'motorway-blocker', longitude: 116.15, latitude: 40.015, tags: '西向东' };
  assert.deepEqual(solve(fast, [camera]).route.coordinates, [fast.points[0], fast.points[3]]);
});

test('overpass and ground road crossings do not connect without shared topology', () => {
  const node = (id, longitude, latitude) => ({ type: 'node', id, longitude, latitude });
  const elements = [node(1,116,40),node(2,116.005,40),node(3,116.01,40),
    node(4,116.005,39.995),node(5,116.005,40),node(6,116.005,40.005),
    { type:'way', id:10, nodes:[1,2,3], tags:{highway:'primary',bridge:'yes',layer:'1'} },
    { type:'way', id:20, nodes:[4,5,6], tags:{highway:'secondary',layer:'0'} }];
  const options = {convert:node=>node,snapLimitMeters:5,alternativeCount:2};
  const crossing = routeOnLocalRoads(elements, [], elements[0], elements[5], options);
  assert.equal(crossing.reason,'NO_CLEAR_CONNECTED_ROUTE');
  const bridge = routeOnLocalRoads(elements, [], elements[0], elements[2], options);
  assert.ok(bridge.route);
  assert.equal(bridge.alternatives.length,1);
  assert.ok(bridge.route.coordinates.every(p=>p.latitude===40));
});

test('Nandian North Road keeps original metadata while blocking both approaches', async () => {
  const { readFileSync } = await import('node:fs');
  const camera = JSON.parse(readFileSync('cardududu-cameras.json')).cameras
    .find(point => point.id === '79550af2603246a90632d0c058eb66d1');
  assert.equal(camera.tags, '西向东');
  const a = { longitude: camera.longitude - .001, latitude: camera.latitude };
  const b = { longitude: camera.longitude + .001, latitude: camera.latitude };
  const route = coordinates => ({ coordinates, roadNames: ['', '南店北路'], roadClasses: ['unknown', 'unknown'] });
  const review = createPointReviewer([camera]);
  assert.equal(review(route([a, b])).length, 1);
  assert.equal(review.hasBlocker(route([a, b])), true);
  assert.equal(review(route([b, a])).length, 1);
  assert.equal(review.hasBlocker(route([b, a])), true);
  const [detail] = review.inspect(route([b, a]));
  assert.equal(detail.matched, true);
  assert.equal(detail.tags, '西向东');
  assert.equal(detail.reviewReason, '待避让');
  assert.equal(review.inspect(route([a, b]))[0].matched, true);
});

test('return at most four different routes, respect smaller requests and never pad a single path',()=>{
  const origin={longitude:116,latitude:40},destination={longitude:116.02,latitude:40};
  const elements=[{type:'node',id:1,...origin},{type:'node',id:2,...destination}];
  function solve(alternativeCount){
    return routeOnLocalRoads(elements,[],origin,destination,{convert:p=>p,snapLimitMeters:3,alternativeCount}).alternatives;
  }
  for(let i=0;i<5;i++){
    elements.push({type:'node',id:i+3,longitude:116.01,latitude:40+i*.00065},
      {type:'way',id:100+i,nodes:[1,i+3,2],tags:{highway:'primary',oneway:'yes'}});
    if(!i)assert.equal(solve(4).length,1);
  }
  assert.equal(solve(2).length,2);
  const routes=solve(9);
  assert.equal(routes.length,4);
  assert.equal(new Set(routes.map(r=>JSON.stringify(r.route.coordinates))).size,4);
  assert.ok(routes.every((r,i)=>!i||routes[i-1].durationSeconds<=r.durationSeconds));
});
