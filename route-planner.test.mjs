import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouteReplay } from './route-planner.mjs';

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
    ['unknown', 'main', 'unknown', 'side', 'main']);
  assert.deepEqual(replay.turns.map(({ direction, roadTransition }) => [direction, roadTransition]),
    [['右转', '辅路'], ['汇入主路', '主路']]);
  assert.equal(replay.turns[0].roadName, '同成街辅路');
  const uncertain = createRouteReplay([start, corner, end, { latitude: 40.001, longitude: 116.004 }], [],
    ['unknown', 'main', 'unknown', 'side']);
  assert.ok(uncertain.turns.every(turn => turn.roadTransition === undefined));
});

test('an unqualified main road and a short offset connector produce one cue per switch',()=>{
  const point=(x,y=0)=>({longitude:116+x/85180,latitude:40+y/111195});
  const path=[point(0),point(300),point(500),point(500,9),point(800,9)];
  const names=['','测试路','测试路辅路','连接街','测试路'];
  const types=['unknown','unknown','side','unknown','unknown'];
  const {turns}=createRouteReplay(path,names,types);
  assert.deepEqual(turns.map(t=>t.direction),['驶入辅路','汇入主路']);
  assert.ok(Math.abs(turns[1].distance-500)<1);
  assert.ok(!createRouteReplay(path,[...names.slice(0,4),'别的路'],types).turns.some(t=>t.roadTransition==='主路'));
  assert.ok(!createRouteReplay(path,[],types).turns.some(t=>t.roadTransition));
  assert.ok(!createRouteReplay([...path.slice(0,4),point(200,9)],names,types).turns.some(t=>t.direction==='汇入主路'));
});
