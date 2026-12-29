import assert from 'node:assert/strict';
import test from 'node:test';
import { createReplayNarration, createRoutePlanner, createRouteReplay, simulationSpeedMetersPerSecond } from './route-planner.mjs';

test('replays the original polyline by distance and skips repeated vertices', () => {
  const start = { latitude: 40, longitude: 116 };
  const corner = { latitude: 40, longitude: 116.001 };
  const end = { latitude: 40.001, longitude: 116.001 };
  const replay = createRouteReplay([start, start, corner, corner, end]);
  assert.deepEqual(replay.pointAt(-1), start);
  assert.deepEqual(replay.pointAt(replay.length + 1), end);
  assert.equal(replay.turns.length, 1);
  assert.equal(replay.turns[0].direction, '左转');
  assert.deepEqual(replay.pointAt(replay.turns[0].distance), corner);
  assert.deepEqual(replay.pointAt(replay.turns[0].distance / 2), { latitude: 40, longitude: 116.0005 });
  assert.equal(createRouteReplay([start, start]), undefined);
});

test('infers right turns and U-turns from travel direction', () => {
  const start = { latitude: 40, longitude: 116 };
  const north = { latitude: 40.001, longitude: 116 };
  const east = { latitude: 40.001, longitude: 116.001 };
  assert.deepEqual(createRouteReplay([start, north, east]).turns.map(turn => turn.direction), ['右转']);
  assert.deepEqual(createRouteReplay([start, north, start]).turns.map(turn => turn.direction), ['掉头']);
  assert.deepEqual(createRouteReplay([start, north]).turns, []);
});

test('detects a rounded right turn before a later left and leaves gentle bends quiet', () => {
  const point = (east, north) => ({
    latitude: 40 + north / 111195,
    longitude: 116 + east / (111195 * Math.cos(40 * Math.PI / 180)),
  });
  const radius = 55;
  const arc = steps => Array.from({ length: steps + 1 }, (_, index) => {
    const angle = index * Math.PI / 18;
    return point(radius * (1 - Math.cos(angle)), radius * Math.sin(angle));
  });
  const rounded = createRouteReplay([point(0, -120), ...arc(9), point(300, radius), point(300, 180)]);
  assert.deepEqual(rounded.turns.map(turn => turn.direction), ['右转', '左转']);
  assert.equal(rounded.turnAt(100).direction, '右转');
  assert.ok(rounded.turns[0].distance > 120 && rounded.turns[0].distance < 120 + radius * Math.PI / 2);
  const gentle = createRouteReplay([point(0, -120), ...arc(3), point(82, 158)]);
  assert.deepEqual(gentle.turns, []);
});

test('combines small heading changes into one wide right turn before the next left', () => {
  const point = (east, north) => ({
    latitude: 40 + north / 111195,
    longitude: 116 + east / (111195 * Math.cos(40 * Math.PI / 180)),
  });
  const radius = 105;
  const curve = (steps, sign) => Array.from({ length: steps + 1 }, (_, index) => {
    const angle = index * Math.PI / 30;
    return point(sign * radius * (1 - Math.cos(angle)), radius * Math.sin(angle));
  });
  const approach = point(0, -100);
  const replay = createRouteReplay([approach, ...curve(15, 1), point(320, radius), point(320, 250)]);
  assert.deepEqual(replay.turns.map(turn => turn.direction), ['右转', '左转']);
  assert.equal(replay.turnAt(95).direction, '右转');
  assert.ok(replay.turns[0].distance < 180, 'the turn is announced near the bend entrance');
  const reverse = createRouteReplay([point(265, radius), ...curve(15, 1).reverse(), approach]);
  assert.deepEqual(reverse.turns.map(turn => turn.direction), ['左转']);
});

test('announces confirmed main and service-road switches without duplicate turn cues', () => {
  const start = { latitude: 40, longitude: 116 };
  const corner = { latitude: 40.001, longitude: 116 };
  const connectorEnd = { latitude: 40.001, longitude: 116.0002 };
  const sideEnd = { latitude: 40.001, longitude: 116.001 };
  const end = { latitude: 40.001, longitude: 116.003 };
  const points = [start, corner, connectorEnd, sideEnd, end];
  const replay = createRouteReplay(points, ['', '同成街主路', '', '同成街辅路', '同成街主路'],
    undefined, ['unknown', 'main', 'unknown', 'side', 'main']);
  assert.deepEqual(replay.turns.map(({ direction, roadTransition }) => [direction, roadTransition]),
    [['右转', '辅路'], ['驶入主路', '主路']]);
  assert.equal(replay.turns[0].roadName, '同成街辅路');
  const uncertain = createRouteReplay([start, corner, end, { latitude: 40.001, longitude: 116.004 }], [], undefined,
    ['unknown', 'main', 'unknown', 'side']);
  assert.ok(uncertain.turns.every(turn => turn.roadTransition === undefined));
});

test('the next reminder points to the first upcoming bend and advances at the corner', () => {
  const start = { latitude: 40, longitude: 116 };
  const firstCorner = { latitude: 40, longitude: 116.002 };
  const secondCorner = { latitude: 40.002, longitude: 116.002 };
  const destination = { latitude: 40.002, longitude: 116.004 };
  const replay = createRouteReplay([start, firstCorner, secondCorner, destination], ['', '甲路', '乙路', '丙路']);
  const first = replay.turnAt(0);
  assert.equal(first.direction, '左转');
  assert.equal(first.roadName, '乙路');
  assert.deepEqual(first.point, firstCorner);
  assert.strictEqual(replay.turnAt(first.distance - 1), first);
  const second = replay.turnAt(first.distance);
  assert.equal(second.direction, '右转');
  assert.equal(second.roadName, '丙路');
  assert.deepEqual(second.point, secondCorner);
  assert.equal(replay.turnAt(second.distance), undefined);
});

test('replay heading follows the outgoing segment and reverses with the route', () => {
  const west = { latitude: 40, longitude: 116 };
  const corner = { latitude: 40, longitude: 116.001 };
  const north = { latitude: 40.001, longitude: 116.001 };
  const forward = createRouteReplay([west, corner, north]);
  const reverse = createRouteReplay([north, corner, west]);
  const departure = forward.poseAt(0);
  assert.deepEqual(departure.point, west);
  assert.ok(departure.ahead.longitude > departure.point.longitude);
  assert.equal(departure.bearing, 90);
  const turn = forward.poseAt(forward.turns[0].distance);
  assert.deepEqual(turn.point, corner);
  assert.ok(turn.ahead.latitude > turn.point.latitude);
  assert.equal(turn.bearing, 0);
  assert.ok(reverse.poseAt(0).ahead.latitude < north.latitude);
  const arrival = reverse.poseAt(reverse.length);
  assert.deepEqual(arrival.point, west);
  assert.ok(arrival.ahead.longitude < arrival.point.longitude);
  assert.equal(arrival.bearing, -90);
});

test('the navigation bearing smooths short zigzags and follows a real turn', () => {
  const start = { latitude: 40, longitude: 116 };
  const corner = { latitude: 40, longitude: 116.002 };
  const replay = createRouteReplay([
    start,
    { latitude: 40, longitude: 116.0009 },
    { latitude: 40.000025, longitude: 116.00092 },
    { latitude: 40, longitude: 116.00094 },
    corner,
    { latitude: 40.002, longitude: corner.longitude },
  ]);
  const cornerDistance = replay.turns[0].distance;
  assert.deepEqual(replay.pointAt(cornerDistance), corner);
  assert.ok(Math.abs(replay.poseAt(78).bearing - 90) > 20);
  assert.ok(Math.abs(replay.viewBearingAt(78) - 90) < 1);
  assert.ok(replay.viewBearingAt(cornerDistance - 10) > replay.viewBearingAt(cornerDistance));
  assert.ok(replay.viewBearingAt(cornerDistance) > replay.viewBearingAt(cornerDistance + 10));
  assert.equal(replay.viewBearingAt(replay.length), 0);
});

test('narration uses named road segments and keeps driving time separate from playback time', () => {
  const start = { latitude: 40, longitude: 116 };
  const corner = { latitude: 40, longitude: 116.01 };
  const end = { latitude: 40.05, longitude: 116.01 };
  const replay = createRouteReplay([start, corner, corner, end], ['', '起始街', '重复坐标', '北行路']);
  const narrator = createReplayNarration(replay, { destination: '选定地点', durationSeconds: 780, destinationGapMeters: 225 });
  const turn = replay.turns[0];
  assert.equal(turn.roadName, '北行路');
  assert.equal(replay.poseAt(turn.distance - 1).road.name, '起始街');
  assert.equal(replay.poseAt(turn.distance).road.name, '北行路');
  const opening = narrator.start(5);
  assert.match(opening, /前往选定地点。全程约6.4公里/);
  assert.match(opening, /按当前倍速约1分钟33秒。地图预计驾车13分钟。先沿起始街行驶/);
  assert.match(narrator.arrival(95), /距标注位置约230米。共行驶约6.4公里，模拟用时1分钟35秒/);
});

test('narration advances through turn preview, near turn, road change, progress and arrival approach', () => {
  const replay = createRouteReplay([
    { latitude: 40, longitude: 116 },
    { latitude: 40, longitude: 116.01 },
    { latitude: 40.05, longitude: 116.01 },
  ], ['', '起始街', '北行路']);
  const narrator = createReplayNarration(replay);
  const turn = replay.turns[0].distance;
  const speed = simulationSpeedMetersPerSecond * 5;
  const read = (distance, { busy = false, voiceEnabled = true } = {}) => narrator.update({
    distance, road: replay.poseAt(distance).road, speed, elapsed: distance / speed, busy, voiceEnabled,
  });
  const muted = read(turn - 350, { voiceEnabled: false });
  assert.match(muted.status, /起始街 · 剩余 .* · 模拟约/);
  assert.equal(muted.text, undefined);
  assert.equal(read(turn - 350).text, '前方约350米左转，驶入北行路。');
  assert.equal(read(turn - 145, { busy: true }).text, undefined);
  assert.equal(read(turn - 140).text, '前方约140米左转，驶入北行路。');
  assert.equal(read(turn - 100).text, undefined);
  assert.equal(read(turn + 160).text, '已驶入北行路，沿此路继续约5.4公里。');
  assert.match(read(2600).text, /目前沿北行路行驶。已行驶约2.6公里，剩余约3.8公里，还需模拟/);
  assert.equal(read(replay.length - 220).text, '即将到达路线终点，剩余约220米。');
  assert.equal(read(replay.length - 40).text, undefined);
});

const origin = { latitude: 40, longitude: 115.998 };
const destination = { latitude: 40.001, longitude: 116.002 };
const camera = { id: 'point', latitude: 40, longitude: 116, tags: '西向东' };
const input = { coordinateSystem: 'GCJ-02', origin, destination };

function path(points, distance, duration, status = 1) {
  const polyline = [...points[0]];
  for (let i = 1; i < points.length; i++) {
    polyline.push(...points[i].map((value, axis) => Math.round((value - points[i - 1][axis]) * 1e6)));
  }
  return { polyline, distance, duration, restriction: { status } };
}

const direct = path([[40, 115.998], [40, 116.002], [40.001, 116.002]], 500, 2);
test('finishes ten initial requests before choosing the route with the fewest points', async () => {
  const start = { latitude: 40, longitude: 115.99 };
  const end = { latitude: 40, longitude: 116.02 };
  const many = path([[40, 115.99], [40, 116.02]], 2700, 3, 0);
  const fewer = path([[40,115.99],[40.001,115.995],[40.001,116.005],[40,116.008],[40,116.02]], 3000, 10, 0);
  const events = [];
  const policies = new Set();
  let calls = 0;
  const unknownCamera = { ...camera, tags: '方向不详' };
  const plan = createRoutePlanner({ cameras: [unknownCamera, { ...unknownCamera, id: 'second', longitude: 116.01 }],
    apiKey: 'test', fetchImpl: async (url) => {
      calls++;
      assert.equal(url.pathname, '/ws/direction/v1/driving/');
      assert.equal(url.searchParams.get('from'), '40.000000,115.990000');
      assert.equal(url.searchParams.get('to'), '40.000000,116.020000');
      assert.ok(!url.searchParams.has('avoid_polygons'));
      assert.ok(!url.searchParams.has('waypoints'));
      policies.add(url.searchParams.get('policy'));
      return Response.json({ status: 0, result: { routes: [calls === 10 ? fewer : many] } });
    } });
  const result = await plan({ ...input, origin: start, destination: end, allowUnverifiedPreview: true },
    { onProgress: (e) => events.push(e) });
  assert.equal(calls, 10);
  assert.equal(result.preview.nearbyPointCount, 1);
  assert.equal(result.route.durationSeconds, 600);
  assert.deepEqual(result.route.coordinates.map((p) => [p.latitude.toFixed(6), p.longitude.toFixed(6)]),
    [['40.000000', '115.990000'], ['40.001000', '115.995000'], ['40.001000', '116.005000'],
      ['40.000000', '116.008000'], ['40.000000', '116.020000']]);
  assert.equal(policies.size, 10);
  assert.equal(events.filter((e) => e.stage === 'initial-request').length, 10);
  const selected = events.find((e) => e.exploration?.kind === 'selected');
  assert.equal(selected.attempt, 10);
  assert.equal(selected.blockers.length, 1);
  assert.equal(selected.route.distanceMeters, 3000);
});

for (const [routeName, expected] of [['测试主路', 0], ['测试辅路', 1], ['测试道路', 1]]) {
  test(`matches side-road camera against explicit road classification: ${routeName}`, async () => {
    const controller = new AbortController();
    const sideCamera = { ...camera, tags: '西向东 辅路' };
    let blockers;
    const plan = createRoutePlanner({ cameras: [sideCamera], apiKey: 'test', fetchImpl: async () =>
      Response.json({ status: 0, result: { routes: [{ ...direct, steps: [
        { road_name: routeName, polyline_idx: [0, 5] },
      ] }] } }) });
    await assert.rejects(plan({ ...input }, {
      signal: controller.signal, onProgress: (event) => {
        if (event.exploration?.kind === 'initial') { blockers = event.blockers; controller.abort(); }
      },
    }), { name: 'AbortError' });
    assert.equal(blockers.length, expected);
    if (expected) assert.equal(blockers[0].pointRoadClass, 'side');
  });
}

for (const rejected of [false, true]) {
  test(`emits drawing events on all ten initial attempts including duplicate/rejected routes (rejected: ${rejected})`, async () => {
    const events = [];
    const cameras = [{ ...camera, latitude: rejected ? 40 : 40.003 }];
    const plan = createRoutePlanner({ cameras, apiKey: 'test', fetchImpl: async () =>
      Response.json({ status: 0, result: { routes: [{ ...direct, restriction: { status: 0 } }] } }) });
    const work = plan(input,
      { onProgress: (e) => events.push(e) });
    if (rejected) await assert.rejects(work, { code: 'NO_SAME_DIRECTION_CLEAR_ROUTE' });
    else await work;
    const drawn = events.filter((e) => e.exploration?.kind === 'initial');
    assert.equal(drawn.length, 10);
    assert.deepEqual(drawn.map((e) => e.attempt), [1,2,3,4,5,6,7,8,9,10]);
    assert.ok(drawn.every((e) => e.route.coordinates.length > 1));
  });
}

test('an opposite-direction camera does not block the route', async () => {
  const events = [];
  const plan = createRoutePlanner({ cameras: [{ ...camera, tags: '东向西' }], apiKey: 'test',
    fetchImpl: async () => Response.json({ status: 0, result: { routes: [{ ...direct, restriction: { status: 0 } }] } }) });
  const result = await plan(input,
    { onProgress: (e) => events.push(e) });
  assert.equal(result.requestCount, 10);
  assert.equal(result.preview, undefined);
  const drawn = events.filter((e) => e.exploration?.kind === 'initial');
  assert.equal(drawn.length, 10);
  assert.ok(drawn.every((e) => e.blockers.length === 0));
  assert.ok(events.some((e) => e.exploration?.kind === 'selected'));
});

test('prefers the verified initial route when the blocker count is tied', async () => {
  const restricted = { ...direct, restriction: { status: 1 } };
  const verified = path([[40, 115.998], [40.004, 116], [40.001, 116.002]], 1600, 5, 0);
  const events = [];
  let requests = 0;
  const plan = createRoutePlanner({ cameras: [], apiKey: 'test', fetchImpl: async () =>
    Response.json({ status: 0, result: { routes: [++requests === 2 ? verified : restricted] } }) });
  const result = await plan({ ...input, allowUnverifiedPreview: true },
    { onProgress: (event) => events.push(event) });
  assert.equal(result.route.distanceMeters, 1600);
  assert.equal(result.preview, undefined);
  assert.equal(events.find((event) => event.attempt === 2 && event.exploration?.kind === 'initial')
    .exploration.bestRoute.restriction, 0);
  const selection = events.find((event) => event.exploration?.kind === 'selected').exploration;
  assert.equal(selection.sourceAttempt, 2);
  assert.deepEqual(selection.restrictionCounts, { clear: 1, restricted: 1, unknown: 0 });
});

test('updates a duplicate route with explicit restriction evidence and preserves a reported restriction on conflict', async () => {
  const statuses = [undefined, 0, 1, 0];
  const events = [];
  let requests = 0;
  const plan = createRoutePlanner({ cameras: [], apiKey: 'test', fetchImpl: async () => {
    const status = statuses[requests++];
    return Response.json({ status: 0, result: { routes: [{ ...direct, restriction: { status } }] } });
  } });
  const result = await plan({ ...input, allowUnverifiedPreview: true },
    { onProgress: (event) => events.push(event) });
  const candidates = events.filter((event) => event.exploration?.kind === 'initial');
  assert.deepEqual(candidates.slice(0, 4).map((event) => event.exploration.bestRoute.restriction), [null, 0, 1, 1]);
  assert.equal(result.route.restriction, 1);
  assert.deepEqual(result.preview, { nearbyPointCount: 0 });
});

test('the Tencent experiment sends the plate and reviews nearby camera points locally', async () => {
  const plan = createRoutePlanner({
    apiKey: 'test', includePointReview: true, initialRequestCount: 1,
    cameras: [{ ...camera, id: 'review', tags: '方向不详', latitude: 40.0002 }],
    fetchImpl: async (url) => {
      assert.equal(url.hostname, 'apis.map.qq.com');
      assert.equal(url.searchParams.get('plate_number'), '京A12345');
      assert.equal(url.searchParams.get('avoid_polygons'), null);
      return Response.json({ status: 0, result: { routes: [direct] } });
    },
  });
  const result = await plan({ ...input, plateNumber: '京A12345',
    allowUnverifiedPreview: true });
  assert.equal(result.provider, 'tencent');
  assert.equal(result.route.restriction, 1);
  assert.equal(result.preview.nearbyPointCount, 0);
  assert.ok(result.routePointReview.some((point) => point.id === 'review' && !point.matched));
});

test('submits 2.3-meter squares around each point and rejects routes that still pass the point', async () => {
  const unclassified = { ...camera, id: 'unclassified', latitude: 40.0002, tags: '方向不详' };
  const opposite = { ...camera, id: 'opposite', longitude: 116.001, tags: '东向西' };
  const sideRoad = { ...camera, id: 'side', longitude: 116.0015, tags: '西向东 辅路' };
  const nearCamera = { ...camera, id: 'near', latitude: 40.000027, longitude: 116.0005 };
  const requests = [];
  const events = [];
  const plan = createRoutePlanner({ cameras: [camera, unclassified, opposite, sideRoad, nearCamera],
    apiKey: 'test', initialRequestCount: 2, fetchImpl: async (url) => {
      requests.push(url);
      return Response.json({ status: 0, result: { routes: [direct] } });
    } });
  await assert.rejects(plan({ ...input, useAvoidanceAreas: true, allowUnverifiedPreview: true },
    { onProgress: (event) => events.push(event) }), { code: 'NO_SAME_DIRECTION_CLEAR_ROUTE' });
  assert.equal(requests.length, 2);
  const centers = requests.map((url) => {
    assert.equal(url.pathname, '/ws/direction/v1/driving/');
    assert.equal(url.searchParams.get('waypoints'), null);
    return url.searchParams.get('avoid_polygons').split('|').map((area) => {
      const corners = area.split(';').map((corner) => corner.split(',').map(Number));
      const [[south, west], , [north, east]] = corners;
      assert.equal(corners.length, 4);
      assert.ok(Math.abs((north - south) * 111_195 - 2.3) < 0.12);
      assert.ok(Math.abs((east - west) * 111_195 * Math.cos(south * Math.PI / 180) - 2.3) < 0.12);
      return ((south + north) / 2).toFixed(6);
    });
  });
  assert.deepEqual(centers, [['40.000200'], ['40.000000', '40.000027', '40.000200']]);
  const second = events.find((event) => event.attempt === 2 && event.exploration?.kind === 'initial');
  assert.deepEqual(Object.fromEntries(second.blockers.map(({ id, avoidanceStatus }) => [id, avoidanceStatus])),
    { [camera.id]: 'intersects', [sideRoad.id]: 'road-unconfirmed', [nearCamera.id]: 'outside' });
  assert.equal(second.exploration.hasSameDirectionBlocker, true);
  assert.ok(events.some((event) => event.exploration?.kind === 'rejected'));
  assert.ok(events.every((event) => event.exploration?.kind !== 'selected'));
});

test('prefers a candidate without any same-direction hit even with more unknown-direction points', async () => {
  const events = [];
  const alternate = path([[40, 115.998], [40.002, 115.999], [40.002, 116.001], [40.001, 116.002]], 900, 3, 0);
  const cameras = [camera, ...[115.9995, 116.0005].map((longitude) => ({
    id: String(longitude), latitude: 40.002, longitude, tags: '方向不详',
  }))];
  const plan = createRoutePlanner({ cameras, apiKey: 'test', initialRequestCount: 1, fetchImpl: async () =>
    Response.json({ status: 0, result: { routes: [{ ...direct, restriction: { status: 0 } }, alternate] } }) });
  const result = await plan({ ...input, allowUnverifiedPreview: true }, { onProgress: (event) => events.push(event) });
  assert.equal(result.route.distanceMeters, 900);
  assert.equal(result.preview.nearbyPointCount, 2);
  assert.equal(events.find((event) => event.exploration?.kind === 'initial').exploration.bestRoute, undefined);
});

test('verifies a manually selected short segment with a single request and ordered waypoints', async () => {
  const from = { latitude: 40, longitude: 115.998 };
  const to = { latitude: 40, longitude: 116.002 };
  const waypoints = [{ latitude: 40.002, longitude: 115.999 }, { latitude: 40.002, longitude: 116.001 }];
  let calls = 0;
  const plan = createRoutePlanner({ cameras: [camera], apiKey: 'test', includePointReview: true,
    initialRequestCount: 1,
    fetchImpl: async (url) => {
      calls++;
      assert.equal(url.searchParams.get('waypoints'), '40.002000,115.999000;40.002000,116.001000');
      const [a, b] = waypoints.map(({ latitude, longitude }) => [latitude, longitude]);
      const routes = [
        path([[40, 115.998], b, a, [40, 116.002]], 700, 2, 0),
        path([[40, 115.998], a, b, [40, 116.002]], 900, 3, 0),
      ];
      return Response.json({ status: 0, result: { routes } });
    } });
  const result = await plan({ ...input, origin: from, destination: to, waypoints });
  assert.equal(calls, 1);
  assert.equal(result.route.distanceMeters, 900);
});


test('submits a learned 2.3-meter area and selects the returned detour clear of the point', async () => {
  const detour = path([[40, 115.998], [40.001, 115.999], [40.001, 116.002]], 650, 3, 0);
  let calls = 0;
  const plan = createRoutePlanner({ cameras: [camera], apiKey: 'test', initialRequestCount: 2,
    fetchImpl: async (url) => {
      calls++;
      if (calls === 1) {
        assert.equal(url.searchParams.get('avoid_polygons'), null);
        return Response.json({ status: 0, result: { routes: [direct] } });
      }
      const corners = url.searchParams.get('avoid_polygons').split(';').map(p => p.split(',').map(Number));
      assert.ok(corners[0][0] < camera.latitude && corners[2][0] > camera.latitude);
      assert.ok(Math.abs((corners[2][0] - corners[0][0]) * 111_195 - 2.3) < 0.12);
      return Response.json({ status: 0, result: { routes: [detour] } });
    } });
  const result = await plan({ ...input, useAvoidanceAreas: true, allowUnverifiedPreview: true });
  assert.equal(calls, 2);
  assert.equal(result.route.distanceMeters, 650);
  assert.equal(result.preview, undefined);
});

test('adaptive avoidance widens a repeated blocker and stops on a clear route', async () => {
  const submissions = [];
  const route = coordinates => ({ coordinates: coordinates.map(([latitude, longitude]) => ({latitude, longitude})),
    restriction: 0 });
  const plan = createRoutePlanner({ cameras: [camera], initialRequestCount: 20, avoidanceAreaLimit: 3,
    prioritizeBestBlockers: true, requestRoutes: async ({ areas }) => {
      submissions.push(areas);
      if (submissions.length < 4) return [route([[40, 115.998], [40, 116.002]])];
      return [route([[40, 115.998], [40.001, 115.999], [40.001, 116.002]])];
    } });
  const result = await plan({ ...input, useAvoidanceAreas: true });
  const widths = submissions.slice(1).map(([area]) => {
    const [south, , north] = area.split(';').map(corner => Number(corner.split(',')[0]));
    return Math.round((north - south) * 111_195 * 10) / 10;
  });
  assert.deepEqual(widths, [2.2, 12, 26]);
  assert.equal(result.requestCount, 4);
});

test('segment exploration rejects a crossing point inside the full review corridor', async () => {
  const anchor = { latitude: 40, longitude: 116 };
  const plan = createRoutePlanner({
    cameras: [{ ...camera, latitude: 40.0002, tags: '南向北' }],
    initialRequestCount: 1,
    prioritizeBestBlockers: true,
    requestRoutes: async ({ waypoints }) => {
      assert.deepEqual(waypoints, []);
      return [{ coordinates: [origin, anchor, { latitude: 40, longitude: 116.002 }, destination], restriction: 0 }];
    },
  });
  await assert.rejects(plan({ ...input, exploreSegments: true, useAvoidanceAreas: true,
    allowUnverifiedPreview: true }), { code: 'POINTS_REMAIN' });
});

test('segment exploration tries generated waypoints and accepts a clearly opposite point', async () => {
  const calls = [];
  const plan = createRoutePlanner({
    cameras: [{ ...camera, tags: '东向西' }, { ...camera, id: 'crossing', latitude: 40.00015, tags: '南向北' }],
    initialRequestCount: 3, prioritizeBestBlockers: true, avoidanceAreaLimit: 3,
    requestRoutes: async ({ waypoints }) => {
      calls.push(waypoints);
      if (!waypoints.length) return [{ coordinates: [origin, { latitude: 40, longitude: 116.002 }, destination], restriction: 0 }];
      const [latitude, longitude] = waypoints[0].split(',').map(Number);
      return [{ coordinates: [origin, { latitude, longitude }, destination], restriction: 0 }];
    },
  });
  await assert.rejects(plan({ ...input, exploreSegments: true, useAvoidanceAreas: true }), { code: 'POINTS_REMAIN' });
  assert.ok(calls[1].length);
  const oppositeOnly = createRoutePlanner({
    cameras: [{ ...camera, tags: '东向西' }],
    prioritizeBestBlockers: true, requestRoutes: async () => [{
      coordinates: [origin, { latitude: 40, longitude: 116.002 }, destination], restriction: 0,
    }],
  });
  const result = await oppositeOnly({ ...input, exploreSegments: true, useAvoidanceAreas: true });
  assert.equal(result.requestCount, 1);
  assert.equal(result.blockerCount, 0);
});

test('a named motorway point is shown for review when the route stays on a different street', async () => {
  const motorwayPoint = { ...camera, name: '京藏高速回龙观桥', tags: '南向北', latitude: 40.0002 };
  const run = road => createRoutePlanner({ cameras: [motorwayPoint], initialRequestCount: 1,
    prioritizeBestBlockers: true, includePointReview: true,
    requestRoutes: async () => [{
      coordinates: [origin, { latitude: 40, longitude: 116.002 }, destination],
      roadNames: [road, road, road], restriction: 0,
    }],
  })({ ...input, exploreSegments: true, useAvoidanceAreas: true });
  const result = await run('龙域中街');
  assert.equal(result.blockerCount, 0);
  assert.equal(result.routePointReview[0].matched, false);
  assert.ok(result.routePointReview[0].reasons.some(reason => reason.includes('不在同一条道路')));
  await assert.rejects(run('京藏高速'), { code: 'POINTS_REMAIN' });
  await assert.rejects(run(''), { code: 'POINTS_REMAIN' });
});


test('stalled segment exploration reaches wider streets on both sides', async () => {
  const end = { latitude: 40, longitude: 116.002 };
  const probes = [];
  const plan = createRoutePlanner({
    cameras: [camera], initialRequestCount: 44, prioritizeBestBlockers: true,
    requestRoutes: async ({ waypoints }) => {
      probes.push(...waypoints.map(point => Number(point.split(',')[0])));
      return [{ coordinates: [origin, end], restriction: 0 }];
    },
  });
  await assert.rejects(plan({ ...input, destination: end, exploreSegments: true, useAvoidanceAreas: true }),
    { code: 'POINTS_REMAIN' });
  assert.ok(probes.some(latitude => latitude > 40.006));
  assert.ok(probes.some(latitude => latitude < 39.994));
});

test('corridor waypoints follow the direction of the current route', async () => {
  const west = { latitude: 40, longitude: 115.998 }, east = { latitude: 40, longitude: 116.002 };
  for (const [origin, destination] of [[west, east], [east, west]]) {
    const corridors = [];
    const plan = createRoutePlanner({
      cameras: [{ ...camera, tags: '东西双向' }], initialRequestCount: 10, prioritizeBestBlockers: true,
      requestRoutes: async ({ waypoints }) => {
        if (waypoints.length === 3) corridors.push(waypoints.map(value => value.split(',').map(Number)));
        return [{ coordinates: [origin, destination], restriction: 0 }];
      },
    });
    await assert.rejects(plan({ ...input, origin, destination, exploreSegments: true, useAvoidanceAreas: true }),
      { code: 'POINTS_REMAIN' });
    assert.ok(corridors.length > 0);
    const direction = Math.sign(destination.longitude - origin.longitude);
    for (const [entry, middle, exit] of corridors) {
      assert.ok((middle[1] - entry[1]) * direction > 0);
      assert.ok((exit[1] - middle[1]) * direction > 0);
      assert.equal(entry[0], middle[0]);
      assert.equal(exit[0], middle[0]);
    }
  }
});

test('checks a later local link before accepting its reconnected whole route', async () => {
  const start = { latitude: 40, longitude: 115.996 };
  const end = { latitude: 40, longitude: 116.004 };
  const calls = [];
  const point = text => {
    const [latitude, longitude] = text.split(',').map(Number);
    return { latitude, longitude };
  };
  const plan = createRoutePlanner({
    cameras: [camera, { ...camera, id: 'earlier', longitude: 115.9991 }],
    initialRequestCount: 5, prioritizeBestBlockers: true,
    requestRoutes: async ({ origin, destination, waypoints }) => {
      calls.push({ origin, destination, waypoints });
      if (origin !== start || destination !== end || waypoints.length === 4) {
        return [{ coordinates: [origin, ...waypoints.map(point), destination], restriction: 0 }];
      }
      return [{ coordinates: [start, end], restriction: 0 }];
    },
  });
  const events = [];
  const result = await plan({ ...input, origin: start, destination: end,
    exploreSegments: true, useAvoidanceAreas: true }, { onProgress: event => events.push(event) });
  assert.deepEqual(events.find(event => event.stage === 'integration-summary'), {
    stage: 'integration-summary', shortRequests: 1, shortReturned: 1, shortPassed: 1,
    wholeRequests: 1, wholeReturned: 1, wholeKept: 1, wholePassed: 1,
  });
  assert.equal(result.requestCount, 5);
  assert.equal(result.blockerCount, 0);
  assert.ok(calls[3].origin.longitude > 115.9991);
  assert.equal(calls[3].waypoints.length, 1);
  assert.equal(calls[4].waypoints.length, 4);
});

test('parallel search asks for a drivable link between two distinct offsets', async () => {
  const start = { latitude: 40, longitude: 115.996 };
  const end = { latitude: 40, longitude: 116.004 };
  const links = [], events = [];
  const readPoint = text => {
    const [latitude, longitude] = text.split(',').map(Number);
    return { latitude, longitude };
  };
  const plan = createRoutePlanner({
    cameras: [camera], initialRequestCount: 5, prioritizeBestBlockers: true,
    requestRoutes: async ({ origin, destination, waypoints }) => {
      const intermediate = waypoints.map(readPoint);
      if (origin !== start || destination !== end) {
        links.push([origin, ...intermediate, destination]);
        return [{ coordinates: links.at(-1), restriction: 0 }];
      }
      const coordinates = waypoints.length === 4 ? [start, ...intermediate, end] : [start, end];
      return [{ coordinates, restriction: 0 }];
    },
  });
  const result = await plan({ ...input, origin: start, destination: end, exploreSegments: true,
    exploreParallelLinks: true, useAvoidanceAreas: true }, { onProgress: event => events.push(event) });
  assert.equal(result.blockerCount, 0);
  assert.equal(links.length, 1);
  const [entry, before, after, exit] = links[0];
  assert.ok(entry.longitude < before.longitude && before.longitude < after.longitude && after.longitude < exit.longitude);
  assert.ok(Math.abs(entry.latitude - before.latitude) < 0.000001);
  assert.ok(Math.abs(after.latitude - exit.latitude) < 0.000001);
  assert.ok(Math.abs(before.latitude - after.latitude) > 0.0008);
  const summary = events.find(event => event.stage === 'integration-summary');
  assert.equal(summary.parallelPassed, 1);
  assert.equal(summary.wholePassed, 1);
});

test('varies where a parallel connection crosses and explores both sides of the route', async () => {
  const start = { latitude: 40, longitude: 115.985 }, end = { latitude: 40, longitude: 116.015 };
  const probes = new Map();
  let style;
  const plan = createRoutePlanner({
    cameras: [camera], initialRequestCount: 23, prioritizeBestBlockers: true,
    requestRoutes: async ({ origin, destination, waypoints }) => {
      if ((origin !== start || destination !== end) && waypoints.length === 2) {
        const anchors = waypoints.map(value => value.split(',').map(Number));
        probes.set(style, { origin, destination, anchors });
      }
      return [{ coordinates: [start, end], restriction: 0 }];
    },
  });
  await assert.rejects(plan({ ...input, origin: start, destination: end, exploreSegments: true,
    exploreParallelLinks: true, useAvoidanceAreas: true }, {
    onProgress(event) { if (event.stage === 'segment-integration') style = event.connectionStyle; },
  }), { code: 'POINTS_REMAIN' });
  assert.ok(probes.has('parallel'));
  assert.ok(probes.get('early').anchors[1][1] < 116);
  assert.ok(probes.get('late').anchors[0][1] > 116);
  const { origin, destination } = probes.get('across');
  assert.ok((origin.latitude - 40) * (destination.latitude - 40) < 0);
});

test('local assembly uses a shared directed road segment but cannot join at a crossing point', async () => {
  const point = (longitude, latitude = 40) => ({ longitude, latitude });
  const start = point(115.99), end = point(116.01);
  const entry = point(115.999), exit = point(116.001);
  const cameras = [{ id: 'early', ...point(115.995), tags: '西向东' },
    { id: 'late', ...point(116.005), tags: '西向东' }];
  const first = [start, point(115.991, 40.002), point(115.997, 40.002), entry, exit, end];
  const request = shared => createRoutePlanner({
    cameras, initialRequestCount: 1, prioritizeBestBlockers: true,
    requestRoutes: async () => [
      { coordinates: first, restriction: 0 },
      { coordinates: [start, entry, ...(shared ? [point(116), exit] : []), point(116.003, 40.002),
        point(116.009, 40.002), end], restriction: 0 },
    ],
  })({ ...input, origin: start, destination: end, exploreSegments: true, joinVerifiedSegments: true,
    useAvoidanceAreas: true, allowUnverifiedPreview: true });

  const result = await request(true);
  assert.equal(result.optimizationMode, 'verified-segments');
  assert.equal(result.blockerCount, 0);
  assert.equal(result.route.restriction, null);
  assert.ok(result.route.coordinates.includes(entry) && result.route.coordinates.includes(exit));
  await assert.rejects(request(false), { code: 'POINTS_REMAIN' });
});

test('a cluster detour enters before the first hit and rejoins beyond the last', async () => {
  const point = longitude => ({ longitude, latitude: 40 });
  const start = point(115.98), end = point(116.02);
  const points = [115.997, 116.003].map((longitude, index) => ({
    id: 'adjacent-' + index, ...point(longitude), tags: '西向东',
  }));
  const clusters = [];
  let style;
  const plan = createRoutePlanner({
    cameras: points, initialRequestCount: 13, prioritizeBestBlockers: true,
    requestRoutes: async ({ origin, destination, waypoints }) => {
      if (style === 'cluster' && origin !== start && waypoints.length === 2) {
        clusters.push({ origin, destination });
      }
      return [{ coordinates: [start, end], restriction: 0 }];
    },
  });
  await assert.rejects(plan({ ...input, origin: start, destination: end, exploreSegments: true,
    exploreParallelLinks: true, useAvoidanceAreas: true }, {
    onProgress(event) { if (event.stage === 'segment-integration') style = event.connectionStyle; },
  }), { code: 'POINTS_REMAIN' });
  assert.ok(clusters.length);
  assert.ok(clusters[0].origin.longitude < points[0].longitude);
  assert.ok(clusters[0].destination.longitude > points[1].longitude);
});
