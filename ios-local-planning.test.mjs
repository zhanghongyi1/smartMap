import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { planForIOS } from './ios-routing.mjs';

const gateway = { latitude: 39.628723513989506, longitude: 116.08056751351067 };
function installAssets(cameras = []) {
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

function fixture(west = 116, cameras = []) {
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
  const { toGcj02, routeOnLocalRoads } = await import('./local-road-router.mjs');
  const n = (id, lon, lat) => ({ type: 'node', id, lon, lat });
  const nodes = [n(1, 116.03, 40), n(2, 116.035, 40.002), n(3, 116.04, 40)];
  const bundled = [...nodes, { type: 'way', id: 10, nodes: [1, 2, 3], tags: { highway: 'residential', name: '原避让道路' } }];
  const partial = { bounds: [116.01, 39.98, 116.035, 40.02], elements: [...nodes,
    { type: 'way', id: 20, nodes: [1, 3], tags: { highway: 'primary', name: '下载片段捷径' } }] };
  globalThis.__smartMapAsset = path => path.includes('downloaded-road-network') ? JSON.stringify(partial)
    : path.includes('cardududu') ? '{"cameras":[]}'
    : path.endsWith('manifest.json') ? JSON.stringify({ tileSize: .05, bounds: [116, 39.9, 116.1, 40.1], tiles: ['2320-800'] })
    : JSON.stringify({ elements: bundled });
  globalThis.__smartMapRequest = () => assert.fail('no provider driving request for local preview');
  const origin = toGcj02(nodes[0]), destination = toGcj02(nodes[2]);
  const expected = routeOnLocalRoads(bundled, [], origin, destination, { snapLimitMeters: 240 });
  const actual = await planForIOS({ origin: inputPoint(origin), destination: inputPoint(destination) }, '');
  assert.deepEqual(actual.route.coordinates, expected.route.coordinates);
  assert.equal(actual.distanceMeters, expected.distanceMeters);
});


test('Longyueyuan to Lenovo east campus returns two ranked local routes', async () => {
  installAssets(JSON.parse(readFileSync('cardududu-cameras.json')).cameras);
  globalThis.__smartMapRequest = () => assert.fail('named local endpoints must not call online routing');
  const result = await planForIOS({ origin: '北京市龙跃苑四区', destination: '北京市联想全球总部东区' }, '');
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(result.route, result.alternatives[0].route);
  assert.ok(result.alternatives.every(c => c.blockerCount === 0));
  assert.notDeepEqual(result.alternatives[0].route.coordinates, result.alternatives[1].route.coordinates);
  assert.equal(result.route.source, 'local');
  assert.equal(result.route.originName, '北京市龙跃苑四区');
  assert.equal(result.route.destinationName, '北京市联想全球总部东区');
  assert.equal(result.destinationCoordinate.longitude, 116.274666);
  assert.equal(result.destinationCoordinate.latitude, 40.047574);
  assert.equal(result.blockerCount, 0);
  assert.ok(result.originGapMeters <= 240 && result.destinationGapMeters <= 240);
});
