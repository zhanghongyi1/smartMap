import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { routeOnLocalRoads, toGcj02 } from './local-road-router.mjs';
import { createPointReviewer, roadLevel } from './route-planner.mjs';

const require = createRequire(import.meta.url);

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

test('fast blocker check preserves direction and named-road exclusions', () => {
  const camera = { id: 'camera', longitude: 116.001, latitude: 40, name: '测试路', tags: '西向东' };
  const review = createPointReviewer([camera]);
  const east = { coordinates: [{ longitude: 116, latitude: 40 }, { longitude: 116.002, latitude: 40 }],
    roadNames: ['', '测试路'], roadClasses: ['unknown', 'unknown'] };
  assert.equal(review.hasBlocker(east), true);
  assert.equal(review(east).length, 1);
  const west = { ...east, coordinates: [...east.coordinates].reverse() };
  assert.equal(review.hasBlocker(west), false);
  assert.deepEqual(review(west), []);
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

test('long trips prefer a reasonable motorway detour without changing displayed travel time', () => {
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
  assert.deepEqual(result.route.coordinates, long.points);
  assert.deepEqual(result.alternatives[0].route, result.route);
  assert.deepEqual(result.alternatives[1].route.coordinates, [long.points[0], long.points[3]]);
  assert.ok(result.durationSeconds > result.alternatives[1].durationSeconds);
  assert.ok(result.durationSeconds <= result.alternatives[1].durationSeconds * 1.3);
  assert.ok(Math.abs(result.durationSeconds - result.distanceMeters / 80 * 3.6) < 1e-7);
  assert.deepEqual(solve(long).route.coordinates, long.points);

  const short = build(.1, .005);
  assert.deepEqual(solve(short).route.coordinates, [short.points[0], short.points[3]]);
  const excessive = build(.3, .04);
  assert.deepEqual(solve(excessive).route.coordinates, [excessive.points[0], excessive.points[3]]);
  const slow = build(.3, .015);
  slow.elements.at(-1).tags.maxspeed = '65';
  assert.deepEqual(solve(slow).route.coordinates, [slow.points[0], slow.points[3]]);
  const camera = { id: 'motorway-blocker', longitude: 116.15, latitude: 40.015, tags: '西向东' };
  assert.deepEqual(solve(long, [camera]).route.coordinates, [long.points[0], long.points[3]]);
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

test('Nandian North Road camera explains opposite-direction exclusion explicitly', async () => {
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
  assert.deepEqual(review(route([b, a])), []);
  assert.equal(review.hasBlocker(route([b, a])), false);
  const [detail] = review.inspect(route([b, a]));
  assert.equal(detail.matched, false);
  assert.equal(detail.directionMatch, 'opposite');
  assert.match(detail.reviewReason, /反向点位.*西向东/);
  assert.equal(review.inspect(route([a, b]))[0].matched, true);
});

test('associates named points with mapped bridge, tunnel or surface roads before checking other decks', () => {
  const start = {longitude:116, latitude:40}, end = {longitude:116.004, latitude:40};
  const camera = {id:'layered', name:'测试路中段', longitude:116.002, latitude:40, tags:'西向东'};
  for (const tags of [{bridge:'yes', layer:'1'}, {tunnel:'yes', layer:'-1'}, {layer:'0'}]) {
    const level = roadLevel({highway:'primary', ...tags});
    const road = {from:start, to:end, name:'测试路', kind:'unknown', level};
    const review = createPointReviewer([camera], [road]);
    const route = other => ({coordinates:[start,end], roadNames:['','测试路'],
      roadLevels:[null,other]});
    assert.equal(review.hasBlocker(route(level)), true);
    const [same] = review.inspect(route(level));
    assert.equal(same.pointLevel, level.kind);
    assert.equal(same.pointLevelSource, 'road');
    assert.equal(same.pointLayer, level.layer);
    const other = roadLevel({highway:'primary', ...(level.kind === 'surface' ? {bridge:'yes',layer:'1'} : {layer:'0'})});
    assert.equal(review.hasBlocker(route(other)), false);
    assert.equal(review(route(other)).length, 0);
    assert.match(review.inspect(route(other))[0].reviewReason, /道路层级不同/);
    assert.equal(review.hasBlocker(route(null)), true);
    assert.equal(review.hasBlocker({...route(level), coordinates:[end,start]}), false);
  }
});

test('does not infer a deck from proximity when road association is ambiguous or incomplete', () => {
  const start = {longitude:116, latitude:40}, end = {longitude:116.004, latitude:40};
  const camera = {id:'ambiguous', name:'测试路', longitude:116.002, latitude:40, tags:'西向东'};
  const surface = roadLevel({highway:'primary', layer:'0'});
  const bridge = roadLevel({highway:'primary', bridge:'yes', layer:'1'});
  const road = {from:start, to:end, name:'测试路', kind:'unknown', level:surface};
  const route = {coordinates:[start,end], roadNames:['','测试路'], roadLevels:[null,bridge]};
  for (const extra of [
    {...road, level:bridge},
    {...road, name:'', level:null},
    {...road, name:'  ', level:null},
    {...road, name:'无名道路', level:null},
    {...road, name:'匝道', level:roadLevel({highway:'primary_link', bridge:'yes',layer:'1'})},
    {...road, level:roadLevel({highway:'primary', bridge:'yes',tunnel:'yes'})},
    {...road, level:null},
  ]) {
    const review = createPointReviewer([camera], [road, extra]);
    assert.equal(review.hasBlocker(route), true);
    assert.equal(review.inspect(route)[0].pointLevel, 'unknown');
  }
  const review = createPointReviewer([{...camera,name:'路口'}], [road]);
  assert.equal(review.hasBlocker(route), true);
  const far = {...road, from:{...start,latitude:40.0002}, to:{...end,latitude:40.0002}};
  assert.equal(createPointReviewer([camera], [far]).inspect(route)[0].pointLevel, 'unknown');
  assert.equal(createPointReviewer([camera], [{...road,level:bridge},
    {...road,level:{...bridge,layer:2}}]).hasBlocker(route), true);
  const secondDeck = {...route,roadLevels:[null,{...bridge,layer:2}]};
  const confirmed = createPointReviewer([camera], [{...road,level:bridge}]);
  assert.equal(confirmed.hasBlocker(secondDeck), false);
  assert.match(confirmed.inspect(secondDeck)[0].reviewReason, /点位为.*层级1.*路线为.*层级2/);
  const labelled = createPointReviewer([{...camera,name:'测试路隧道'}], [road]);
  assert.equal(labelled.hasBlocker(route), false);
  assert.equal(labelled.inspect(route)[0].pointLevelSource, 'label');
});

test('layer-aware search, page verification and saved-route rechecks agree at an overpass', () => {
  const nodes = [
    {type:'node',id:1,longitude:116,latitude:40},
    {type:'node',id:2,longitude:116.004,latitude:40},
    {type:'node',id:3,longitude:116.002,latitude:39.998},
    {type:'node',id:4,longitude:116.002,latitude:40.002},
  ];
  const roads = [
    {type:'way',id:10,nodes:[1,2],tags:{highway:'primary',name:'高架大道',bridge:'yes',layer:'1'}},
    {type:'way',id:20,nodes:[3,4],tags:{highway:'secondary',name:'地面大道',layer:'0'}},
  ];
  const cameras = [{id:'ground',name:'地面大道中段',longitude:116.002,latitude:40,
    tags:'南向北',sourceCategory:'1',updatedAt:'2020-03-18 11:12:00',commentCount:0}];
  const options = {convert:node=>node,snapLimitMeters:5};
  const result = routeOnLocalRoads([...nodes,...roads], cameras, nodes[0], nodes[1], options);
  assert.ok(result.route);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.points[0].pointLevel, 'surface');
  assert.match(result.points[0].reviewReason, /道路层级不同/);
  assert.equal(routeOnLocalRoads([...nodes,...roads], cameras, nodes[2], nodes[3], options).reason,
    'NO_CLEAR_CONNECTED_ROUTE');
  const {verifyCameras, verifiedRoutes} = require('./miniprogram/utils/route-validation');
  const [verified] = verifiedRoutes(JSON.parse(JSON.stringify(result)), verifyCameras(cameras));
  assert.ok(verified);
  const saved = {...verified, route:verified, blockers:[]};
  assert.equal(verifiedRoutes(saved, verifyCameras(cameras)).length, 1);
  const updated = [{...cameras[0],longitude:116.00201}];
  assert.equal(verifiedRoutes(saved, verifyCameras(updated)).length, 0,
    'new point coordinates must not reuse incomplete saved road context');
  const invalid = {...result,route:{...result.route,roadContext:{points:[],roads:[{}]}}};
  assert.deepEqual(verifiedRoutes(invalid, verifyCameras(cameras)), []);
  const legacy = {...result,route:{...result.route}};
  delete legacy.route.roadContext;
  assert.deepEqual(verifiedRoutes(legacy, verifyCameras(cameras)), []);
});

test('reroutes over a connected bridge instead of a blocked surface road', () => {
  const nodes = [
    {type:'node',id:1,longitude:116,latitude:40},
    {type:'node',id:2,longitude:116.004,latitude:40},
    {type:'node',id:3,longitude:116,latitude:40.0002},
    {type:'node',id:4,longitude:116.004,latitude:40.0002},
  ];
  const roads = [
    {type:'way',id:10,nodes:[1,2],tags:{highway:'primary',name:'地面大道',layer:'0'}},
    {type:'way',id:20,nodes:[1,3,4,2],tags:{highway:'primary',name:'高架大道',bridge:'yes',layer:'1'}},
  ];
  const cameras = [{id:'ground',name:'地面大道',longitude:116.002,latitude:40,tags:'西向东'}];
  const options = {convert:node=>node,snapLimitMeters:5};
  const direct = routeOnLocalRoads([...nodes,...roads], [], nodes[0], nodes[1], options);
  assert.equal(direct.route.coordinates.length, 2);
  const result = routeOnLocalRoads([...nodes,...roads], cameras, nodes[0], nodes[1], options);
  assert.deepEqual(result.route.coordinates,
    [nodes[0],nodes[2],nodes[3],nodes[1]].map(({longitude,latitude}) => ({longitude,latitude})));
  assert.equal(result.points[0].pointLevel, 'surface');
  assert.equal(result.points[0].matched, false);
  const {verifyCameras, verifiedRoutes} = require('./miniprogram/utils/route-validation');
  assert.equal(verifiedRoutes(result, verifyCameras(cameras)).length, 1);
});

test('binds the real Xianghongqi point to both North Fifth Ring carriageways without inventing a bridge level', () => {
  const camera = JSON.parse(readFileSync(new URL('./cardududu-cameras.json', import.meta.url))).cameras
    .find(point => point.id === 'n0BnWq78eDDl6TsR2ZSsWi0TlE2BEQmn4r873nhdXHLOGvdu');
  const elements = new Map();
  for (const tile of ['2325-799', '2325-800']) {
    const data = gunzipSync(readFileSync(new URL(`./local-road-tiles/${tile}.json.gz`, import.meta.url)));
    for (const element of JSON.parse(data).elements) elements.set(element.type + element.id, element);
  }
  const roads = [128620735,128620736].flatMap(id => {
    const way = elements.get('way' + id);
    return way.nodes.slice(1).map((node, index) => ({
      from:toGcj02(elements.get('node' + way.nodes[index])),
      to:toGcj02(elements.get('node' + node)),
      name:way.tags.name, kind:'main', level:roadLevel(way.tags),
    }));
  });
  const review = createPointReviewer([camera], roads);
  const west = {...camera,longitude:camera.longitude - .001};
  const east = {...camera,longitude:camera.longitude + .001};
  const route = (name, coordinates = [west,east]) => ({
    coordinates, roadNames:['',name], roadClasses:['unknown','unknown'],
  });
  for (const name of ['北五环','五环路','北五环路','五环主路']) {
    for (const coordinates of [[west,east],[east,west]]) {
      const current = route(name, coordinates);
      assert.equal(review.hasBlocker(current), true);
      const [point] = review.inspect(current);
      assert.equal(point.pointRoadName, '五环');
      assert.equal(point.pointRoadClass, 'main');
      assert.equal(point.pointLevel, 'unknown');
      assert.equal(point.directionMatch, 'same');
    }
  }
  assert.equal(review.hasBlocker(route('黑山扈路')), false);
  assert.match(review.inspect(route('黑山扈路'))[0].reviewReason, /不在同一条道路/);
  assert.equal(review.hasBlocker(route('北五环辅路')), false);
  for (const name of ['', '匝道', 'S50', '厢红旗桥']) {
    assert.equal(review.hasBlocker(route(name)), true, 'unknown roads and possible aliases remain conservative');
  }
  const saved = route('黑山扈路');
  saved.roadContext = review.context(saved);
  assert.equal(createPointReviewer([camera]).hasBlocker(JSON.parse(JSON.stringify(saved))), false);
});

test('keeps ring-road binding conservative for landmarks, negation, service roads and unnamed alternatives', () => {
  const start = {longitude:116,latitude:40}, end = {longitude:116.004,latitude:40};
  const camera = {id:'ring',name:'五环路厢红旗桥',longitude:116.002,latitude:40,tags:'东西双向'};
  const road = {from:start,to:end,name:'北五环',kind:'main',level:null};
  const route = {coordinates:[start,end],roadNames:['','黑山扈路']};
  for (const value of [
    {...camera,name:'厢红旗桥'},
    {...camera,name:'五环外厢红旗桥'},
    {...camera,name:'五环路附近'},
    {...camera,name:'五环路辅路'},
    {...camera,name:'五环路桥下'},
    {...camera,tags:'东西双向（不是五环路）'},
    {...camera,name:'五环路与四环路'},
    {...camera,name:'五环路入口'},
  ]) {
    const review = createPointReviewer([value], [road]);
    assert.equal(review.hasBlocker(route), true);
    assert.equal(review.inspect(route)[0].pointRoadName, null);
  }
  for (const extra of [
    {...road,name:''},
    {...road,name:'无名道路'},
    {...road,name:'匝道',level:roadLevel({highway:'motorway_link'})},
  ]) {
    const review = createPointReviewer([camera], [road,extra]);
    assert.equal(review.hasBlocker(route), true);
    assert.equal(review.inspect(route)[0].pointRoadName, null);
  }
  const far = {...road,from:{...start,latitude:40.0002},to:{...end,latitude:40.0002}};
  assert.equal(createPointReviewer([camera], [far]).hasBlocker(route), true);
});

test('search and independent verification avoid an untagged ring road without blocking a separate street', () => {
  const nodes = [
    {type:'node',id:1,longitude:116,latitude:40},
    {type:'node',id:2,longitude:116.004,latitude:40},
    {type:'node',id:3,longitude:116.002,latitude:39.998},
    {type:'node',id:4,longitude:116.002,latitude:40.002},
  ];
  const elements = [...nodes,
    {type:'way',id:10,nodes:[1,2],tags:{highway:'motorway',name:'北五环',oneway:'no'}},
    {type:'way',id:20,nodes:[3,4],tags:{highway:'secondary',name:'黑山扈路',layer:'0'}},
  ];
  const cameras = [{id:'ring',name:'五环路厢红旗桥',longitude:116.002,latitude:40,tags:'东西双向'}];
  const options = {convert:node=>node,snapLimitMeters:5};
  const result = routeOnLocalRoads(elements, cameras, nodes[2], nodes[3], options);
  assert.ok(result.route);
  assert.equal(result.points[0].pointRoadName, '五环');
  assert.equal(result.points[0].pointLevel, 'unknown');
  assert.equal(result.points[0].matched, false);
  const {verifyCameras, verifiedRoutes} = require('./miniprogram/utils/route-validation');
  const verified = verifiedRoutes(result, verifyCameras(cameras));
  assert.equal(verified.length, 1);
  const saved = {...verified[0],route:verified[0],blockers:[]};
  assert.equal(verifiedRoutes(JSON.parse(JSON.stringify(saved)), verifyCameras(cameras)).length, 1);
  for (const [from,to] of [[nodes[0],nodes[1]],[nodes[1],nodes[0]]]) {
    assert.equal(routeOnLocalRoads(elements, cameras, from, to, options).reason, 'NO_CLEAR_CONNECTED_ROUTE');
  }
});
