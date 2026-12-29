import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { planForIOS } from './ios-routing.mjs';

const fixtureCameras = [{id:'far',name:'测试',longitude:117,latitude:41}];
const gateway = { latitude: 39.628723513989506, longitude: 116.08056751351067 };
function installAssets(cameras = fixtureCameras) {
  globalThis.__smartMapAsset = path => {
    if (path.endsWith('downloaded-road-network.json')) return null;
    if (path.endsWith('cardududu-cameras.json')) return JSON.stringify({ cameras });
    const file = 'ios/Resources/' + path.replace(/^\.\//, '');
    return path.endsWith('manifest.json') ? readFileSync(file, 'utf8') : gunzipSync(readFileSync(file + '.gz')).toString();
  };
}
function encode(points) {
  return points.flatMap((p, i) => i ? [(p.latitude - points[i - 1].latitude) * 1e6,
    (p.longitude - points[i - 1].longitude) * 1e6] : [p.latitude, p.longitude]);
}

test('bundled corridor supports Doudian services to Longyueyuan', async () => {
  installAssets(JSON.parse(readFileSync('cardududu-cameras.json')).cameras);
  const result = await planForIOS({ origin: '窦店服务区', destination: '龙跃苑四区' }, '');
  assert.equal(result.route.source, 'local');
  assert.equal(result.blockerCount, 0);
  assert.ok(result.originGapMeters < 20);
});

function fixture(west = 116, cameras = fixtureCameras) {
  const elements = [];
  for (let i = 0; i <= 100; i++) elements.push({ type: 'node', id: i + 1, lat: 40, lon: west + i * .001 });
  elements.push({ type: 'way', id: 200, nodes: elements.map(n => n.id), tags: { highway: 'primary', name: '测试道路' } });
  const network = { bounds: [west, 39.9, west + .1, 40.1], elements };
  globalThis.__smartMapAsset = path => path.includes('downloaded-road-network') ? JSON.stringify(network)
    : path.includes('cardududu') ? JSON.stringify({ cameras })
    : JSON.stringify({ bounds: [120, 42, 121, 43], tiles: [], tileSize: .05 });
  return network;
}
const inputPoint = p => `${p.longitude},${p.latitude}`;
test('bundled Jingxiong expressway exit 18 keeps the signed destination through the iOS session', async () => {
  const {toGcj02} = await import('./shared/engine/local-road-router.js');
  const {createSession} = await import('./shared/ios.js');
  installAssets();
  const position = (lon,lat) => inputPoint(toGcj02({lon,lat}));
  const result = await planForIOS({origin:position(116.1757612,39.6497902),
    destination:position(116.1850914,39.665061)},'');
  const exit = result.guidanceSteps.find(step=>step.exitNumber==='18');
  assert.equal(exit?.instruction,'靠右，走18号出口');
  assert.equal(exit.toward,'窦店');
  const drive = createSession(JSON.stringify(result.alternatives[0]),false);
  const prompts = [];
  for (let ms=0;ms<100000;ms+=500) {
    const frame = JSON.parse(drive(ms,1,1));
    if (frame.progress>=exit.distance) break;
    if (frame.prompt) prompts.push(frame.prompt);
  }
  assert.ok(prompts.some(text=>text.includes('靠右，走18号出口，往窦店方向')));
  assert.equal(prompts.at(-1),'靠右，走18号出口');
});

test('avoidance preview never calls Tencent driving as an automatic fallback', async () => {
  fixture();
  globalThis.__smartMapRequest = () => assert.fail('local avoidance must never call Tencent driving');
  await assert.rejects(planForIOS({ origin: '115.8,40.0013', destination: '116.066,40.0013' }, 'test-key'), /本地路网未覆盖/);
});

test('planning stops if the local avoidance data is malformed', async () => {
  globalThis.__smartMapAsset = () => '{"cameras":null}';
  await assert.rejects(planForIOS({ origin: '116.01,40', destination: '116.02,40' }, ''),
    /无法进行避让复核/);
});

test('bundled fallback does not mix in a partial downloaded shortcut', async () => {
  const { toGcj02, routeOnLocalRoads } = await import('./shared/engine/local-road-router.js');
  const n = (id, lon, lat) => ({ type: 'node', id, lon, lat });
  const nodes = [n(1, 116.03, 40), n(2, 116.035, 40.002), n(3, 116.04, 40)];
  const bundled = [...nodes, { type: 'way', id: 10, nodes: [1, 2, 3], tags: { highway: 'residential', name: '原避让道路' } }];
  const partial = { bounds: [116.01, 39.98, 116.035, 40.02], elements: [...nodes,
    { type: 'way', id: 20, nodes: [1, 3], tags: { highway: 'primary', name: '下载片段捷径' } }] };
  globalThis.__smartMapAsset = path => path.includes('downloaded-road-network') ? JSON.stringify(partial)
    : path.includes('cardududu') ? JSON.stringify({cameras:fixtureCameras})
    : path.endsWith('manifest.json') ? JSON.stringify({ tileSize: .05, bounds: [116, 39.9, 116.1, 40.1], tiles: ['2320-800'] })
    : JSON.stringify({ elements: bundled });
  globalThis.__smartMapRequest = () => assert.fail('no provider driving request for local preview');
  const origin = toGcj02(nodes[0]), destination = toGcj02(nodes[2]);
  const expected = routeOnLocalRoads(bundled, [], origin, destination, { snapLimitMeters: 240 });
  const actual = await planForIOS({ origin: inputPoint(origin), destination: inputPoint(destination) }, '');
  assert.deepEqual(actual.route.coordinates, expected.route.coordinates);
  const { createRouteReplay } = await import('./shared/engine/route-planner.js');
  assert.equal(actual.distanceMeters, createRouteReplay(expected.route.coordinates).length);
});


test('Longyueyuan to Lenovo east campus returns four ranked local routes', async () => {
  installAssets(JSON.parse(readFileSync('cardududu-cameras.json')).cameras);
  globalThis.__smartMapRequest = () => assert.fail('named local endpoints must not call online routing');
  const result = await planForIOS({ origin: '北京市龙跃苑四区', destination: '北京市联想全球总部东区' }, '');
  assert.equal(result.alternatives.length, 4);
  assert.ok(result.alternatives.every((r,i,a) => !i || r.durationSeconds >= a[i-1].durationSeconds));
  assert.deepEqual(result.route, result.alternatives[0].route);
  assert.ok(result.alternatives.every(c => c.blockerCount === 0));
  // The two G6 main-road closures do not exclude these frontage segments.
  const frontages = ['242307927:269422663:13742213081','1534209617:6488326433:610850315',
    '1531850516:12535478455:13961570787'];
  for (const edge of frontages) {
    assert.ok(result.alternatives.some(option=>option.directedEdges.includes(edge)),edge);
  }
  for (const option of result.alternatives) {
    assert.ok(!option.points.some(point=>point.matched));
    assert.ok(!option.directedEdges.includes('127693585:237546888:4711340630'));
    assert.ok(!option.directedEdges.includes('127693587:4712765534:610849414'));
  }
  assert.notDeepEqual(result.alternatives[0].route.coordinates, result.alternatives[1].route.coordinates);
  assert.equal(result.route.source, 'local');
  assert.equal(result.route.originName, '北京市龙跃苑四区');
  assert.equal(result.route.destinationName, '北京市联想全球总部东区');
  assert.equal(result.destinationCoordinate.longitude, 116.274666);
  assert.equal(result.destinationCoordinate.latitude, 40.047574);
  assert.equal(result.blockerCount, 0);
  assert.ok(result.originGapMeters <= 240 && result.destinationGapMeters <= 240);
});

test('iOS rejoins through an open downstream ramp only when it improves the remaining trip', async () => {
  const {toGcj02} = await import('./shared/engine/local-road-router.js');
  const node = (id,x,y=0) => ({type:'node',id,lon:116+x/85180,lat:40+y/111195});
  const road = (id,nodes,name='',highway='motorway_link',maxspeed=36,oneway='yes') =>
    ({type:'way',id,nodes,tags:{name,highway,maxspeed,oneway}});
  const elements = [
    node(1,0),node(2,1000),node(3,3000),node(4,7500),node(5,26000),
    node(12,1000,45),node(13,3000,45),node(14,7500,45),
    road(101,[1,2,3,4,5],'长途主路','motorway',90,'no'),
    // Compare an unrelated parallel road with a same-name one-way frontage.
    road(102,[12,13,14,5],'滨河路辅路','primary',45,'no'),
    road(110,[2,12],'','motorway_link',36,'no'),road(111,[13,3]),road(112,[14,4]),
  ];
  const point = x => toGcj02(node(0,x));
  const closed = (id,x) => ({id,name:'测试封闭路段',...point(x),tags:'主路 双向'});
  const ban = {type:'relation',id:501,tags:{type:'restriction',restriction:'no_left_turn'},
    members:[{type:'way',role:'from',ref:102},{type:'node',role:'via',ref:13},{type:'way',role:'to',ref:111}]};
  async function plan({edgeWeights={},second=false,restricted=false,reverse=false,sameRoad=false}={}) {
    const cameras = [closed('A',2000)];
    if (second) cameras.push(closed('B',6200));
    const network = {bounds:[115.9,39.9,116.5,40.1],elements:restricted?[...elements,ban]:elements};
    if (sameRoad) network.elements = elements.map(e=>e.id===102 ? {...e,tags:{...e.tags,name:'长途辅路',oneway:'yes'}} : e);
    globalThis.__smartMapAsset = path => path.includes('downloaded-road-network') ? JSON.stringify(network)
      : path.includes('cardududu') ? JSON.stringify({cameras})
      : path.endsWith('manifest.json') ? JSON.stringify({bounds:[120,42,121,43],tiles:[],tileSize:.05}) : null;
    const [a,b] = reverse ? [26000,0] : [0,26000];
    const result = await planForIOS({origin:inputPoint(point(a)),destination:inputPoint(point(b)),edgeWeights},'');
    for (const option of result.alternatives) {
      assert.equal(option.blockerCount,0);
      assert.ok(!option.directedEdges.some(k=>['101:2:3','101:3:2'].includes(k)));
      if (second) assert.ok(!option.directedEdges.includes('101:3:4'));
    }
    return result;
  }
  const first = await plan();
  const viaFrontage = await plan({sameRoad:true});
  assert.deepEqual(viaFrontage.directedEdges,first.directedEdges);
  assert.ok(viaFrontage.roadNames.includes('长途辅路'));
  assert.deepEqual(first.directedEdges,['101:1:2','110:2:12','102:12:13','111:13:3','101:3:4','101:4:5']);
  assert.ok(first.junctions.some(j=>j.connection?.direction==='汇入主路'));
  for (const options of [{edgeWeights:{'101:3:4':3}},{restricted:true},{second:true}]) {
    const later = await plan(options);
    assert.deepEqual(later.directedEdges,['101:1:2','110:2:12','102:12:13','102:13:14','112:14:4','101:4:5']);
  }
  const stay = await plan({edgeWeights:{'101:3:4':3,'101:4:5':3}});
  assert.equal(stay.directedEdges.at(-1),'102:14:5');
  const reverse = await plan({reverse:true});
  assert.deepEqual(reverse.directedEdges,['102:5:14','102:14:13','102:13:12','110:12:2','101:2:1']);
});
