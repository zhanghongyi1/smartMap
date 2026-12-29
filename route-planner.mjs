function wait(milliseconds, _, { signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, milliseconds);
    const abort = () => { clearTimeout(timer); cleanup(); reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

const tencentDrivingUrl = 'https://apis.map.qq.com/ws/direction/v1/driving/';
const metersPerDegree = 111_195;
const directionalMatchRadiusMeters = 10;
const unknownDirectionMatchRadiusMeters = 12;
const preciseReviewRadiusMeters = 35;
// Half of the requested 2.3×2.3 meter avoidance square.
const avoidanceHalfSizeMeters = 1.15;
const avoidanceRadiusMeters = 300;
const maxAvoidanceAreas = 32;
const planningPolicies = [
  'LEAST_TIME,REAL_TRAFFIC', 'LEAST_TIME,REAL_TRAFFIC,LEAST_FEE',
  'LEAST_TIME,REAL_TRAFFIC,AVOID_HIGHWAY', 'LEAST_TIME,REAL_TRAFFIC,HIGHROAD_FIRST',
  'LEAST_TIME',
];
const initialExplorationPolicies = [
  ...planningPolicies,
  'LEAST_TIME,LEAST_FEE', 'LEAST_TIME,AVOID_HIGHWAY',
  'LEAST_TIME,HIGHROAD_FIRST', 'LEAST_TIME,HIGHWAY_FIRST',
  'LEAST_TIME,REAL_TRAFFIC,HIGHWAY_FIRST',
  'LEAST_TIME,LEAST_FEE,AVOID_HIGHWAY', 'LEAST_TIME,LEAST_FEE,HIGHROAD_FIRST',
  'LEAST_TIME,LEAST_FEE,HIGHWAY_FIRST', 'LEAST_TIME,REAL_TRAFFIC,LEAST_FEE,AVOID_HIGHWAY',
  'LEAST_TIME,REAL_TRAFFIC,LEAST_FEE,HIGHROAD_FIRST', 'LEAST_TIME,REAL_TRAFFIC,LEAST_FEE,HIGHWAY_FIRST',
];
const cellSize = 0.01;
const directionToleranceDegrees = 40;
// Cardinal point labels on diagonal roads use the local iOS planner's tolerance.
const frontageHeadingToleranceDegrees = 55;
const bearings = { 北: 0, 东北: 45, 东: 90, 东南: 135, 南: 180, 西南: 225, 西: 270, 西北: 315 };

export class RouteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validPoint(point) {
  return Number.isFinite(point?.longitude) && Math.abs(point.longitude) <= 180
    && Number.isFinite(point?.latitude) && Math.abs(point.latitude) <= 85;
}

function formatPoint({ longitude, latitude }) {
  return `${longitude.toFixed(6)},${latitude.toFixed(6)}`;
}

function formatTencentPoint({ longitude, latitude }) {
  return `${latitude.toFixed(6)},${longitude.toFixed(6)}`;
}

function roadClass(text = '') {
  const main = /主路|主辅/.test(text), side = /辅路|主辅/.test(text);
  return main && side ? 'both' : main ? 'main' : side ? 'side' : 'unknown';
}

function isDifferentNamedRoad(camera, routeRoad) {
  const label = `${camera.name ?? ''} ${camera.tags ?? ''}`;
  if (!routeRoad || /无名|未命名|匝道|连接线/.test(routeRoad)) return false;
  const motorway = label.match(/([京沪津渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]{2}高速)/)?.[1];
  if (!motorway || /辅路|主辅|匝道/.test(label)) return false;
  const sameMotorway = routeRoad.includes(motorway)
    || (motorway === '京藏高速' && /G6(?!\d)|八达岭高速/.test(routeRoad));
  if (sameMotorway) return roadClass(routeRoad) === 'side';
  // A different named street or bridge is positive evidence; unnamed segments
  // and other highways may be mapped as connectors or route aliases.
  return !/高速|国道|快速路/.test(routeRoad) && /[路街道桥巷]/.test(routeRoad);
}

function cameraBearings(camera) {
  const tags = camera.tags?.replace(/[\s\p{Cf}]/gu, '') ?? '';
  const text = tags || camera.name?.replace(/[\s\p{Cf}]/gu, '') || '';
  if (/待确认|待确定|待定|不详|未知|不确定/.test(text)) return [];

  const result = new Set();
  for (const [, from, to] of text.matchAll(/([东西南北]{1,2})[向往至]([东西南北]{1,2})/g)) {
    if (Object.hasOwn(bearings, from) && Object.hasOwn(bearings, to)
      && Math.abs(bearings[from] - bearings[to]) === 180) result.add(bearings[to]);
  }
  if (/(东西|西东)(双向|方向|向)/.test(text)) {
    result.add(bearings.东);
    result.add(bearings.西);
  }
  if (/(南北|北南)(双向|方向|向)/.test(text)) {
    result.add(bearings.南);
    result.add(bearings.北);
  }
  if (/双向|双方向/.test(text) && result.size === 1) result.add(([...result][0]+180)%360);
  return [...result];
}

function segmentBearing(start, end) {
  const x = (end.longitude - start.longitude) * Math.cos(start.latitude * Math.PI / 180);
  const y = end.latitude - start.latitude;
  return x === 0 && y === 0 ? null : Math.atan2(x, y) * 180 / Math.PI;
}

function directionFor(bearingsForCamera, roadBearing) {
  if (!bearingsForCamera.length || roadBearing === null) return 'unknown';
  const change = Math.min(...bearingsForCamera.map((bearing) => Math.abs((roadBearing - bearing + 540) % 360 - 180)));
  if (change <= directionToleranceDegrees) return 'same';
  if (change >= 180 - directionToleranceDegrees) return 'opposite';
  return 'crossing';
}

function projectToSegment(point, start, end) {
  const longitudeScale = metersPerDegree * Math.cos(point.latitude * Math.PI / 180);
  const x = (point.longitude - start.longitude) * longitudeScale;
  const y = (point.latitude - start.latitude) * metersPerDegree;
  const dx = (end.longitude - start.longitude) * longitudeScale;
  const dy = (end.latitude - start.latitude) * metersPerDegree;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared)) : 0;
  return { distance: Math.hypot(x - t * dx, y - t * dy), fraction: t };
}

const distanceToSegment = (point, start, end) => projectToSegment(point, start, end).distance;

function indexPoints(cameras) {
  const cells = new Map();
  const cell = (value) => Math.floor(value / cellSize);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const camera of cameras) {
    if (!validPoint(camera)) throw new Error('Invalid camera coordinates in the point dataset.');
    const x = cell(camera.longitude);
    const y = cell(camera.latitude);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    const key = `${x},${y}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push({ camera, bearingsForCamera: cameraBearings(camera),
      pointRoadClass: roadClass(`${camera.name ?? ''} ${camera.tags ?? ''}`) });
  }

  return function nearbyPoints(coordinates, roadClasses = [], reviewRadiusMeters = 0, allowOpposite = false, roadNames = [], stopAfterFirst = false) {
    if (!cells.size) return stopAfterFirst ? false : [];
    const matches = stopAfterFirst ? null : new Map();
    // Covers the point matching distance at every latitude in the dataset.
    for (let i = 1; i < coordinates.length; i++) {
      const start = coordinates[i - 1];
      const end = coordinates[i];
      const roadBearing = segmentBearing(start, end);
      if (roadBearing === null) continue;
      const longitudeScale = metersPerDegree * Math.cos(Math.max(Math.abs(start.latitude), Math.abs(end.latitude)) * Math.PI / 180);
      const marginDegrees = Math.max(0.0005, reviewRadiusMeters / longitudeScale);
      const west = Math.max(minX, cell(Math.min(start.longitude, end.longitude) - marginDegrees));
      const east = Math.min(maxX, cell(Math.max(start.longitude, end.longitude) + marginDegrees));
      const south = Math.max(minY, cell(Math.min(start.latitude, end.latitude) - marginDegrees));
      const north = Math.min(maxY, cell(Math.max(start.latitude, end.latitude) + marginDegrees));
      for (let x = west; x <= east; x++) {
        for (let y = south; y <= north; y++) {
          for (const { camera, bearingsForCamera, pointRoadClass } of cells.get(`${x},${y}`) ?? []) {
            const distanceMeters = distanceToSegment(camera, start, end);
            const halfWidth = bearingsForCamera.length ? directionalMatchRadiusMeters : unknownDirectionMatchRadiusMeters;
            if (distanceMeters > (reviewRadiusMeters || halfWidth)) continue;
            const routeRoadClass = roadClasses[i] ?? 'unknown';
            const roadMismatch = (['main', 'side'].includes(pointRoadClass) && ['main', 'side'].includes(routeRoadClass)
              && pointRoadClass !== routeRoadClass) || isDifferentNamedRoad(camera, roadNames[i]);
            if (!reviewRadiusMeters && roadMismatch) continue;
            const directionMatch = directionFor(bearingsForCamera, roadBearing);
            if (allowOpposite && (directionMatch === 'opposite' || roadMismatch)) continue;
            if (stopAfterFirst) return true;
            const reasons = [];
            if (reviewRadiusMeters) {
              if (distanceMeters > halfWidth) reasons.push(`距线路超过匹配阈值 ${halfWidth} 米`);
              if (roadMismatch) reasons.push('点位与路线不在同一条道路或主辅路');
              if (directionMatch === 'opposite') reasons.push('数据标注为反向');
              if (directionMatch === 'crossing') reasons.push('数据标注方向与路段交叉');
            }
            const previous = matches.get(camera.id);
            const same = directionMatch === 'same';
            const preferMatch = !previous || (reviewRadiusMeters ? distanceMeters < previous.distanceMeters
              : (same && previous.directionMatch !== 'same')
                || (same === (previous.directionMatch === 'same') && distanceMeters < previous.distanceMeters));
            if (preferMatch) {
              matches.set(camera.id, { ...camera, distanceMeters, directionMatch, roadBearing, segmentIndex: i, pointRoadClass, routeRoadClass, reasons });
            }
          }
        }
      }
    }
    if (stopAfterFirst) return false;
    return [...matches.values()].sort((a, b) => a.distanceMeters - b.distanceMeters);
  };
}

export function createPointReviewer(cameras) {
  const nearbyPoints = indexPoints(cameras);
  const review = route => nearbyPoints(route.coordinates, route.roadClasses, preciseReviewRadiusMeters, true, route.roadNames);
  // Road search only needs to know whether an edge is blocked. Keep the full
  // ordered point list for final whole-route review and callers that display it.
  review.hasBlocker = route => nearbyPoints(route.coordinates, route.roadClasses,
    preciseReviewRadiusMeters, true, route.roadNames, true);
  // General review also flags crossing points. Only propagate the original
  // travel heading to a frontage, even on diagonally aligned carriageways.
  review.hasFrontageSource = route => review(route).some(point => {
    if (point.pointRoadClass === 'side') return false;
    if (point.directionMatch !== 'crossing') return true;
    return cameraBearings(point).some(heading =>
      Math.abs((point.roadBearing - heading + 540) % 360 - 180) <= frontageHeadingToleranceDegrees);
  });
  review.inspect = route => {
    const matched = new Set(review(route).map(point => point.id));
    return nearbyPoints(route.coordinates, route.roadClasses, preciseReviewRadiusMeters, false, route.roadNames)
      .map(point => {
        const isMatched = matched.has(point.id);
        const exclusion = point.reasons.find(reason => /反向|不在同一条道路/.test(reason));
        return { ...point, matched: isMatched, reviewReason: isMatched ? '待避让'
          : exclusion === '数据标注为反向' ? `反向点位（标注${point.tags || '反向'}）`
          : exclusion ?? '点位信息' };
      });
  };
  return review;
}

function visitsWaypointsInOrder(coordinates, waypoints, toleranceMeters = 25) {
  let previous = -1;
  return waypoints.every((waypoint) => {
    for (let i = 1; i < coordinates.length; i++) {
      const { distance, fraction } = projectToSegment(waypoint, coordinates[i - 1], coordinates[i]);
      const progress = i - 1 + fraction;
      if (distance <= toleranceMeters && progress > previous) {
        previous = progress;
        return true;
      }
    }
    return false;
  });
}

function routeConnects(coordinates, origin, destination, toleranceMeters) {
  const first = coordinates[0], last = coordinates.at(-1);
  return first && last && distanceToSegment(origin, first, first) <= toleranceMeters
    && distanceToSegment(destination, last, last) <= toleranceMeters;
}

function routeLength(coordinates) {
  return coordinates.slice(1).reduce((total, point, index) =>
    total + distanceToSegment(point, coordinates[index], coordinates[index]), 0);
}

export function createRouteReplay(coordinates, roadNames = [], maneuvers, roadClasses = []) {
  const stops = [], distances = [];
  let road;
  let length = 0;
  for (const [index, point] of coordinates.entries()) {
    const previous = stops.at(-1);
    if (previous) {
      const step = distanceToSegment(point, previous.point, previous.point);
      if (step === 0) {
        distances.push(length);
        continue;
      }
      const name = roadNames[index]?.trim() || '';
      if (!road || road.name !== name) road = { name, start: length };
      length += step;
      road.end = length;
    }
    stops.push({ point, distance: length, road });
    distances.push(length);
  }
  if (stops.length < 2) return undefined;

  function segmentIndexAt(distance) {
    let low = 0, high = stops.length - 1;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (stops[middle].distance <= distance) low = middle;
      else high = middle;
    }
    return low;
  }

  function pointAt(distance, index = segmentIndexAt(distance)) {
    if (distance <= 0) return stops[0].point;
    if (distance >= length) return stops.at(-1).point;
    const from = stops[index], to = stops[index + 1];
    const fraction = (distance - from.distance) / (to.distance - from.distance);
    return {
      latitude: from.point.latitude + (to.point.latitude - from.point.latitude) * fraction,
      longitude: from.point.longitude + (to.point.longitude - from.point.longitude) * fraction,
    };
  }

  function poseAt(distance) {
    const index = segmentIndexAt(distance);
    const point = pointAt(distance, index);
    const from = stops[index], to = stops[index + 1];
    // Project a long enough vector for a stable heading when the map is zoomed out.
    const scale = 40 / (to.distance - from.distance);
    const ahead = {
      latitude: point.latitude + (to.point.latitude - from.point.latitude) * scale,
      longitude: point.longitude + (to.point.longitude - from.point.longitude) * scale,
    };
    return { point, ahead, bearing: segmentBearing(point, ahead), road: to.road };
  }

  function viewBearingAt(distance) {
    // Frame the direction of the road over several vertices, while the car
    // itself still follows the original polyline at the exact replay distance.
    const before = pointAt(distance - 18);
    const after = pointAt(distance + 18);
    return segmentBearing(before, after) ?? poseAt(distance).bearing;
  }

  function headingChangeAt({ point, distance }, window) {
    const incoming = segmentBearing(pointAt(distance - window), point);
    const outgoing = segmentBearing(point, pointAt(distance + window));
    if (incoming === null || outgoing === null) return 0;
    return (outgoing - incoming + 540) % 360 - 180;
  }

  function appendTurn(turns, index, change, repeatSpacing) {
    const { point, distance, road } = stops[index];
    const magnitude = Math.abs(change);
    const direction = magnitude >= 150 ? '掉头' : change < 0 ? '左转' : '右转';
    const previous = turns.at(-1);
    if (previous && distance - previous.distance < (direction === previous.direction ? repeatSpacing : 14)) {
      if (magnitude <= previous.magnitude) return;
      turns.pop();
    }
    const nextRoad = stops[index + 1].road;
    const roadName = nextRoad === road ? '' : nextRoad.name;
    turns.push({ distance, direction, roadName, point, magnitude });
  }

  const turns = [];
  if (!Array.isArray(maneuvers)) {
    for (let i = 1; i < stops.length - 1; i++) {
      const stop = stops[i];
      // Ignore short, noisy edges when measuring the change in direction.
      const window = Math.min(22, stop.distance, length - stop.distance);
      if (window < 6) continue;
      const change = headingChangeAt(stop, window);
      if (Math.abs(change) >= 42) appendTurn(turns, i, change, 32);
    }

    // A channelized turn can distribute a large direction change across many
    // short segments. Use a longer sample only where no close turn was found.
    const curvedTurns = [];
    let nextSharpTurn = 0;
    for (let i = 1; i < stops.length - 1; i++) {
      const stop = stops[i];
      const window = Math.min(65, stop.distance, length - stop.distance);
      if (window < 35) continue;
      while (turns[nextSharpTurn]?.distance < stop.distance - 50) nextSharpTurn++;
      if (turns[nextSharpTurn]?.distance <= stop.distance + 50) continue;
      const change = headingChangeAt(stop, window);
      if (Math.abs(change) >= 58) appendTurn(curvedTurns, i, change, 65);
    }
    turns.push(...curvedTurns);
    turns.sort((a, b) => a.distance - b.distance);

    // A wide channelized corner can exceed the heading windows above. Group
    // consecutive small changes in the same direction and locate the cue in
    // the first part of the bend, before the vehicle is already turning out.
    const segmentBearings = stops.slice(1).map((stop, index) => segmentBearing(stops[index].point, stop.point));
    let bend = [];
    const wideTurns = [];
    function finishBend() {
      if (bend.length >= 3) {
        const first = stops[bend[0].index].distance;
        const last = stops[bend.at(-1).index].distance;
        const change = bend.reduce((total, corner) => total + corner.change, 0);
        if (Math.abs(change) >= 60 && !turns.some(turn => turn.distance >= first - 12 && turn.distance <= last + 12)) {
          let accumulated = 0;
          const cue = bend.find(corner => {
            accumulated += corner.change;
            return Math.abs(accumulated) >= Math.abs(change) / 3;
          });
          appendTurn(wideTurns, cue.index, change, 32);
        }
      }
      bend = [];
    }
    for (let i = 1; i < stops.length - 1; i++) {
      const incoming = segmentBearings[i - 1], outgoing = segmentBearings[i];
      const change = (outgoing - incoming + 540) % 360 - 180;
      if (Math.abs(change) < 3) continue;
      if (bend.length && (Math.sign(change) !== Math.sign(bend[0].change)
          || stops[i].distance - stops[bend.at(-1).index].distance > 35
          || stops[i].distance - stops[bend[0].index].distance > 150)) finishBend();
      if (Math.abs(change) < 42) bend.push({ index: i, change });
      else finishBend();
    }
    finishBend();
    turns.push(...wideTurns);
    turns.sort((a, b) => a.distance - b.distance);
  }
  const turnPoints = Array.isArray(maneuvers)
    ? maneuvers.map(({ index, direction, roadName }) => ({
      distance: distances[index], point: coordinates[index], direction, roadName,
    })).filter(turn => turn.distance > 0 && turn.distance < length).sort((a, b) => a.distance - b.distance)
    : turns.map(({ distance, direction, roadName, point }) => ({ distance, direction, roadName, point }));
  let lastClass, lastClassEnd;
  for (let i = 1; i < roadClasses.length && i < distances.length; i++) {
    const kind = roadClasses[i];
    if ((kind !== 'main' && kind !== 'side') || distances[i] === distances[i - 1]) continue;
    if (lastClass && lastClass !== kind && distances[i - 1] - lastClassEnd <= 90) {
      const transition = kind === 'main' ? '主路' : '辅路';
      const distance = lastClassEnd;
      const nearby = turnPoints.reduce((closest, turn) => {
        if (turn.roadTransition || !/^(左转|右转|偏左转|偏右转|靠左|靠右)$/.test(turn.direction)
            || Math.abs(turn.distance - distance) > 32) return closest;
        return !closest || Math.abs(turn.distance - distance) < Math.abs(closest.distance - distance) ? turn : closest;
      }, undefined);
      if (nearby) {
        nearby.roadTransition = transition;
        nearby.roadName = roadNames[i]?.trim() || nearby.roadName;
      } else {
        turnPoints.push({ distance, point: pointAt(distance), direction: `驶入${transition}`,
          roadName: roadNames[i]?.trim() || '', roadTransition: transition });
      }
    }
    lastClass = kind;
    lastClassEnd = distances[i];
  }
  turnPoints.sort((a, b) => a.distance - b.distance);
  return { length, pointAt, poseAt, viewBearingAt, turns: turnPoints,
    turnAt: distance => turnPoints.find(turn => turn.distance > distance) };
}

export const simulationSpeedMetersPerSecond = 50 / 3.6;

function spokenDistance(meters) {
  if (meters >= 1_000) return `${Math.round(meters / 100) / 10}公里`;
  return meters >= 10 ? `${Math.round(meters / 10) * 10}米` : `${Math.ceil(meters)}米`;
}

function spokenDuration(seconds) {
  const total = Math.max(1, Math.ceil(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const remainder = total % 60;
  return [hours && `${hours}小时`, minutes && `${minutes}分钟`, remainder && `${remainder}秒`].filter(Boolean).join('');
}

export function createReplayNarration(replay, { destination, durationSeconds, destinationGapMeters } = {}) {
  const { length, turnAt } = replay;
  const firstRoad = replay.poseAt(0).road;
  let lastTurn, turnPhase = 0, lastCueTime = -Infinity;
  let lastReportDistance = 0, lastReportTime = 0, approachSpoken = false;
  let spokenRoad = firstRoad;

  function start(rate) {
    const place = destination ? `前往${destination}。` : '';
    const drivingTime = durationSeconds > 0 ? `地图预计驾车${spokenDuration(durationSeconds)}。` : '';
    const departureRoad = firstRoad.name ? `先沿${firstRoad.name}行驶。` : '';
    const playbackTime = spokenDuration(length / (simulationSpeedMetersPerSecond * rate));
    return `开始模拟。${place}全程约${spokenDistance(length)}，按当前倍速约${playbackTime}。${drivingTime}${departureRoad}`;
  }

  function arrival(elapsed) {
    const gap = destinationGapMeters >= 20 ? `距标注位置约${spokenDistance(destinationGapMeters)}。` : '';
    const place = destination ? `目的地${destination}。` : '';
    return `已到达路线终点。${place}${gap}共行驶约${spokenDistance(length)}，模拟用时${spokenDuration(elapsed)}。`;
  }

  function update({ distance, road, speed, elapsed, voiceEnabled, busy }) {
    const turn = turnAt(distance);
    if (turn !== lastTurn) {
      lastTurn = turn;
      turnPhase = 0;
    }
    const remaining = length - distance;
    const untilTurn = turn ? turn.distance - distance : Infinity;
    const turnText = turn ? `${turn.direction}${turn.roadName ? `，驶入${turn.roadName}` : ''}` : '';
    const remainingTime = spokenDuration(remaining / speed);
    const status = [road.name, `剩余 ${spokenDistance(remaining)} · 模拟约${remainingTime}`].filter(Boolean).join(' · ');
    if (!voiceEnabled) return { status };

    let text;
    const closeDistance = Math.max(40, speed * 2.6);
    const advanceDistance = Math.max(200, speed * 7);
    const phase = untilTurn <= closeDistance ? 2 : untilTurn <= advanceDistance ? 1 : 0;
    if (phase > turnPhase && (!busy || (phase === 2 && turnPhase === 0 && elapsed - lastCueTime >= 1.5))) {
      turnPhase = phase;
      const approach = phase === 2 && untilTurn <= 20 ? '即将' : `前方约${spokenDistance(untilTurn)}`;
      text = `${approach}${turnText}。`;
    }
    if (!text && !busy && elapsed - lastCueTime >= 3) {
      const arrivalDistance = Math.max(160, speed * 5);
      if (!turn && !approachSpoken && remaining <= arrivalDistance) {
        approachSpoken = true;
        text = `即将到达路线终点，剩余约${spokenDistance(remaining)}。`;
      } else if (untilTurn > advanceDistance && remaining > arrivalDistance) {
        if (road.name && road !== spokenRoad && road.end - distance >= Math.max(45, speed)) {
          spokenRoad = road;
          text = `已驶入${road.name}，沿此路继续约${spokenDistance(road.end - distance)}。`;
        } else if (distance - lastReportDistance >= 2_000 || elapsed - lastReportTime >= 40) {
          lastReportDistance = distance;
          lastReportTime = elapsed;
          const currentRoad = road.name ? `目前沿${road.name}行驶。` : '';
          text = `${currentRoad}已行驶约${spokenDistance(distance)}，剩余约${spokenDistance(remaining)}，还需模拟约${remainingTime}。`;
        }
      }
    }
    if (text) lastCueTime = elapsed;
    return { status, text };
  }

  return { start, update, arrival };
}

// Providers can sample a straight road differently between requests. Split at
// already returned vertices that lie on the line, so shared segments can match.
function providerVertices(parts) {
  const size = 0.001, cells = new Map(), seen = new Set();
  const cell = value => Math.floor(value / size);
  for (const { route } of parts) {
    for (const point of route.coordinates) {
      const key = formatPoint(point);
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = cell(point.longitude) + ':' + cell(point.latitude);
      if (!cells.has(bucket)) cells.set(bucket, []);
      cells.get(bucket).push(point);
    }
  }
  return (start, end) => {
    const west = cell(Math.min(start.longitude, end.longitude) - 0.00002);
    const east = cell(Math.max(start.longitude, end.longitude) + 0.00002);
    const south = cell(Math.min(start.latitude, end.latitude) - 0.00002);
    const north = cell(Math.max(start.latitude, end.latitude) + 0.00002);
    if ((east - west + 1) * (north - south + 1) > 150) return [end];
    const points = [];
    for (let x = west; x <= east; x++) {
      for (let y = south; y <= north; y++) {
        for (const point of cells.get(x + ':' + y) ?? []) {
          const { distance, fraction } = projectToSegment(point, start, end);
          if (distance <= 0.25 && fraction > 0.0001 && fraction < 0.9999) points.push({ point, fraction });
        }
      }
    }
    return [...points.sort((a, b) => a.fraction - b.fraction).map(({ point }) => point), end];
  };
}

// Each search state is a directed road edge. A route may transfer to another
// provider response only after sharing that edge, never at a mere crossing.
function joinProviderRoutes(parts, match) {
  const edges = new Map(), starts = new Set(), ends = new Set();
  const split = providerVertices(parts);
  for (const [partIndex, { route, startsTrip, endsTrip }] of parts.entries()) {
    let previous;
    for (let index = 1; index < route.coordinates.length; index++) {
      let start = route.coordinates[index - 1];
      const name = route.roadNames?.[index] ?? '';
      const kind = route.roadClasses?.[index] ?? 'unknown';
      for (const end of split(start, route.coordinates[index])) {
        const from = formatPoint(start), to = formatPoint(end);
        if (from === to) continue;
        const length = distanceToSegment(start, end, end);
        const key = JSON.stringify([from, to, name, kind, length < 8 ? partIndex : null]);
        let edge = edges.get(key);
        if (!edge) {
          edge = { start, end, length, name, kind, next: new Set() };
          edges.set(key, edge);
        }
        if (previous) previous.next.add(edge);
        else if (startsTrip) starts.add(edge);
        previous = edge;
        start = end;
      }
    }
    if (endsTrip && previous) ends.add(previous);
  }

  const queue = [], scores = new Map(), parent = new Map();
  function enqueue(edge, distance, previous) {
    if (distance >= (scores.get(edge) ?? Infinity)) return;
    if (edge.allowed === undefined) edge.allowed = !match({
      coordinates: [edge.start, edge.end], roadNames: ['', edge.name], roadClasses: ['unknown', edge.kind],
    }).length;
    if (!edge.allowed) return;
    scores.set(edge, distance);
    if (previous) parent.set(edge, previous);
    let low = 0, high = queue.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (queue[middle].distance < distance) low = middle + 1;
      else high = middle;
    }
    queue.splice(low, 0, { edge, distance });
  }
  for (const edge of starts) enqueue(edge, edge.length);
  while (queue.length) {
    const { edge, distance } = queue.shift();
    if (distance !== scores.get(edge)) continue;
    if (ends.has(edge)) {
      const path = [];
      for (let current = edge; current; current = parent.get(current)) path.push(current);
      path.reverse();
      return {
        coordinates: [path[0].start, ...path.map(segment => segment.end)],
        roadNames: ['', ...path.map(segment => segment.name)],
        roadClasses: ['unknown', ...path.map(segment => segment.kind)],
        distanceMeters: distance, durationSeconds: null, restriction: null,
      };
    }
    for (const next of edge.next) enqueue(next, distance + next.length, edge);
  }
}

// Walk the provider's actual route before and after the hit. The entry and
// exit can land on different headings when the original road bends.
function moveAlongRoute(coordinates, segmentIndex, origin, distanceMeters) {
  const direction = Math.sign(distanceMeters);
  let remaining = Math.abs(distanceMeters);
  let from = origin;
  for (let index = segmentIndex; index > 0 && index < coordinates.length; index += direction) {
    const start = coordinates[index - 1], end = coordinates[index];
    const to = direction > 0 ? end : start;
    const length = distanceToSegment(from, to, to);
    if (length >= remaining && length > 0) {
      const fraction = remaining / length;
      return {
        latitude: from.latitude + (to.latitude - from.latitude) * fraction,
        longitude: from.longitude + (to.longitude - from.longitude) * fraction,
        bearing: segmentBearing(start, end),
      };
    }
    remaining -= length;
    from = to;
  }
}

function offsetAcrossRoad(point, bearing, meters) {
  const radians = bearing * Math.PI / 180;
  return {
    latitude: point.latitude + Math.sin(radians) * meters / metersPerDegree,
    longitude: point.longitude - Math.cos(radians) * meters
      / (metersPerDegree * Math.cos(point.latitude * Math.PI / 180)),
  };
}

// Try nearby parallel streets on both sides of the segment that produced a hit.
function* segmentDetours(route, point, { expanded = false, connectionStyle } = {}) {
  const start = route.coordinates[point.segmentIndex - 1];
  const end = route.coordinates[point.segmentIndex];
  if (!start || !end) return;
  const scale = metersPerDegree * Math.cos(point.latitude * Math.PI / 180);
  const dx = (end.longitude - start.longitude) * scale;
  const dy = (end.latitude - start.latitude) * metersPerDegree;
  const length = Math.hypot(dx, dy);
  if (!length) return;
  const { fraction } = projectToSegment(point, start, end);
  const longitude = start.longitude + (end.longitude - start.longitude) * fraction;
  const latitude = start.latitude + (end.latitude - start.latitude) * fraction;
  const side = dx * (point.latitude - latitude) * metersPerDegree
    - dy * (point.longitude - longitude) * scale;
  const away = side > 0 ? -1 : 1;
  const projected = { latitude, longitude };
  const sample = distance => moveAlongRoute(route.coordinates, point.segmentIndex, projected, distance);
  if (connectionStyle) {
    // The inner two points ask the provider to find a drivable connection
    // between roads, rather than jumping between parallel lines on the map.
    for (const [near, far] of [[45, 150], [150, 420], [420, 1050], [85, 240], [240, 700], [700, 1400]]) {
      const crossing = Math.max(35, Math.round((far - near) * 0.3));
      const shift = Math.max(90, Math.round(far * 0.4));
      const switchAt = connectionStyle === 'early' || connectionStyle === 'across' ? -shift
        : connectionStyle === 'late' ? shift : 0;
      const span = Math.max(125, Math.round(far * 0.7), Math.abs(switchAt) + crossing + 55);
      const samples = [-span, switchAt - crossing, switchAt + crossing, span].map(sample);
      if (samples.some(point => !point)) continue;
      for (const side of [away, -away]) {
        for (const [first, second] of [[near, far], [far, near]]) {
          const exitSide = connectionStyle === 'across' ? -side : side;
          yield samples.map((point, index) => offsetAcrossRoad(point, point.bearing,
            index < 2 ? side * first : exitSide * second));
        }
      }
    }
    return;
  }

  // Interleave short access streets and wider alternatives before spending the
  // request budget on every variation of the same junction.
  const distances = expanded ? [45, 150, 420, 85, 240, 700, 1400, 1000]
    : [45, 150, 420, 85, 240, 700, 1000];
  for (const distance of distances) {
    const approach = Math.max(65, Math.round(distance * 0.65));
    const entry = sample(-approach);
    const exit = sample(approach);
    for (const offset of [distance * away, -distance * away]) {
      const anchor = along => ({
        longitude: longitude + (along * dx - offset * dy) / (length * scale),
        latitude: latitude + (along * dy + offset * dx) / (length * metersPerDegree),
      });
      if (distance >= 150) yield [anchor(-approach), anchor(approach)];
      yield [anchor(0)];
      if (entry && exit) yield [
        offsetAcrossRoad(entry, entry.bearing, offset),
        anchor(0),
        offsetAcrossRoad(exit, exit.bearing, offset),
      ];
      if (distance < 150) yield [anchor(-approach), anchor(approach)];
    }
  }
}

// Keep a detour off the original road across adjacent hits, rather than
// asking the provider to rejoin it between successive trouble spots.
function* clusterDetours(route, blockers) {
  const { coordinates } = route;
  const cumulative = [0];
  for (let i = 1; i < coordinates.length; i++) {
    cumulative.push(cumulative.at(-1) + distanceToSegment(coordinates[i], coordinates[i - 1], coordinates[i - 1]));
  }
  const total = cumulative.at(-1);
  const positioned = blockers.map(point => {
    const index = point.segmentIndex;
    const { fraction } = projectToSegment(point, coordinates[index - 1], coordinates[index]);
    return { point, station: cumulative[index - 1] + fraction * (cumulative[index] - cumulative[index - 1]) };
  }).sort((a, b) => a.station - b.station);
  const groups = [];
  for (const hit of positioned) {
    const group = groups.at(-1);
    if (group && hit.station - group.at(-1).station <= 1000 && hit.station - group[0].station <= 2200) group.push(hit);
    else groups.push([hit]);
  }
  for (const group of groups.reverse()) {
    const first = group[0].station, last = group.at(-1).station;
    if (group.length < 2 || last - first < 35) continue;
    for (const width of [90, 250, 500, 130, 750, 1050]) {
      const lead = Math.max(110, width * 0.7);
      const stations = [Math.max(1, first - lead), first, last, Math.min(total - 1, last + lead)];
      if (stations[1] - stations[0] < 20 || stations[3] - stations[2] < 20) continue;
      const samples = stations.map(station => moveAlongRoute(coordinates, 1, coordinates[0], station));
      if (!samples.every(validPoint)) continue;
      for (const side of [1, -1]) {
        yield {
          anchors: samples.map(point => offsetAcrossRoad(point, point.bearing, width * side)),
          blockedIds: new Set(group.map(hit => hit.point.id)),
        };
      }
    }
  }
}

// Prepare a generous endpoint envelope for the map before any provider request.
// Route validation still uses the complete index, including detours outside it.
function prepareReviewPoints(cameras, origin, destination) {
  const latitudeScale = metersPerDegree;
  const longitudeScale = metersPerDegree * Math.cos(Math.max(Math.abs(origin.latitude), Math.abs(destination.latitude)) * Math.PI / 180);
  const directDistance = Math.hypot(
    (destination.latitude - origin.latitude) * latitudeScale,
    (destination.longitude - origin.longitude) * longitudeScale,
  );
  const marginMeters = Math.max(2000, directDistance * 0.15);
  const bounds = {
    south: Math.max(-85, Math.min(origin.latitude, destination.latitude) - marginMeters / latitudeScale),
    north: Math.min(85, Math.max(origin.latitude, destination.latitude) + marginMeters / latitudeScale),
    west: Math.max(-180, Math.min(origin.longitude, destination.longitude) - marginMeters / longitudeScale),
    east: Math.min(180, Math.max(origin.longitude, destination.longitude) + marginMeters / longitudeScale),
  };
  const points = cameras.filter((point) => point.latitude >= bounds.south && point.latitude <= bounds.north
    && point.longitude >= bounds.west && point.longitude <= bounds.east)
    .map(({ id, name, latitude, longitude, tags }) => ({ id, name, latitude, longitude, tags }));
  return { points, bounds, marginMeters, indexedPointCount: cameras.length };
}

function avoidanceArea(point, halfSizeMeters = avoidanceHalfSizeMeters) {
  const dy = halfSizeMeters / metersPerDegree;
  const dx = dy / Math.cos(point.latitude * Math.PI / 180);
  const { latitude, longitude } = point;
  return [[-dy, -dx], [-dy, dx], [dy, dx], [dy, -dx]]
    .map(([y, x]) => formatTencentPoint({ latitude: latitude + y, longitude: longitude + x })).join(';');
}

function routeIntersectsArea(coordinates, area) {
  const [southwest, , northeast] = area.split(';');
  const [south, west] = southwest.split(',').map(Number);
  const [north, east] = northeast.split(',').map(Number);
  return coordinates.slice(1).some((end, index) => {
    const start = coordinates[index];
    let entry = 0;
    let exit = 1;
    for (const [from, to, low, high] of [
      [start.latitude, end.latitude, south, north],
      [start.longitude, end.longitude, west, east],
    ]) {
      if (from === to) {
        if (from < low || from > high) return false;
        continue;
      }
      const t1 = (low - from) / (to - from);
      const t2 = (high - from) / (to - from);
      entry = Math.max(entry, Math.min(t1, t2));
      exit = Math.min(exit, Math.max(t1, t2));
      if (entry > exit) return false;
    }
    return true;
  });
}

function numberOrNull(value) {
  if (Number.isFinite(value)) return value;
  return typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null;
}

function parseTencentPath(path) {
  const encoded = path.polyline;
  if (!Array.isArray(encoded) || encoded.length < 4 || encoded.length % 2 !== 0
    || !encoded.every(Number.isFinite)) {
    throw new RouteError(502, 'INVALID_PROVIDER_ROUTE', '腾讯算路服务没有返回完整路线。');
  }
  const coordinates = [];
  let latitude = encoded[0];
  let longitude = encoded[1];
  for (let i = 0; i < encoded.length; i += 2) {
    if (i > 0) {
      latitude += encoded[i] / 1_000_000;
      longitude += encoded[i + 1] / 1_000_000;
    }
    const point = { latitude, longitude };
    if (!validPoint(point)) throw new RouteError(502, 'INVALID_PROVIDER_ROUTE', '腾讯算路服务返回了无效坐标。');
    coordinates.push(point);
  }
  if (!coordinates.some((point) => point.latitude !== coordinates[0].latitude || point.longitude !== coordinates[0].longitude)) {
    throw new RouteError(502, 'INVALID_PROVIDER_ROUTE', '腾讯算路服务没有返回可行驶的路线。');
  }

  const durationMinutes = numberOrNull(path.duration);
  const restrictionStatus = numberOrNull(path.restriction?.status);
  const restrictionByStatus = { 0: 0, 1: 1, 3: 0, 4: 1 };
  const roadClasses = Array(coordinates.length).fill('unknown');
  const roadNames = Array(coordinates.length).fill('');
  const providerSteps = Array.isArray(path.steps) ? path.steps : [];
  const maneuvers = [];
  const actions = new Map([
    ['左转', '左转'], ['右转', '右转'], ['偏左转', '偏左转'], ['偏右转', '偏右转'],
    ['左后转', '左后转'], ['右后转', '右后转'], ['左转掉头', '掉头'], ['左转调头', '掉头'],
    ['掉头', '掉头'], ['靠左', '靠左'], ['靠右', '靠右'], ['进入环岛', '进入环岛'], ['直行', null],
  ]);
  let hasProviderActions = false;
  providerSteps.forEach((step, stepIndex) => {
    const start = step?.polyline_idx?.[0];
    const end = step?.polyline_idx?.[1];
    if (!Number.isInteger(start) || !Number.isInteger(end)) return;
    const first = Math.floor(start / 2);
    const last = Math.floor(end / 2);
    // Use explicit road names only; an instruction may describe a future turn.
    const name = typeof step.road_name === 'string' ? step.road_name : '';
    const kind = roadClass(name);
    if (last > 0 && last < coordinates.length && last >= first && actions.has(step.act_desc)) {
      hasProviderActions = true;
      const direction = actions.get(step.act_desc);
      const nextRoad = providerSteps[stepIndex + 1]?.road_name;
      if (direction) maneuvers.push({ index: last, direction,
        roadName: typeof nextRoad === 'string' && nextRoad !== name ? nextRoad : '' });
    }
    for (let j = Math.max(1, first + 1); j <= Math.min(last, roadClasses.length - 1); j++) {
      roadClasses[j] = kind;
      roadNames[j] = name;
    }
  });
  return {
    coordinates,
    roadClasses,
    roadNames,
    ...(hasProviderActions && { maneuvers }),
    distanceMeters: numberOrNull(path.distance),
    durationSeconds: durationMinutes === null ? null : durationMinutes * 60,
    restriction: restrictionByStatus[restrictionStatus] ?? null,
  };
}

function browserRouteURL(endpoint, parameters) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(parameters);
  return url;
}

function browserRequestOptions(signal) {
  const timeout = AbortSignal.timeout(6_000);
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

export function createRoutePlanner({
  cameras, apiKey, fetchImpl = fetch, requestIntervalMs = 0, initialRequestCount = 10,
  makeURL = browserRouteURL, requestOptions = browserRequestOptions,
  includePointReview = false, requestRoutes, avoidanceAreaLimit = maxAvoidanceAreas, prioritizeBestBlockers = false,
}) {
  const nearbyPoints = indexPoints(cameras);
  let nextRequestAt = 0;

  async function waitForRequestSlot(signal) {
    let remaining = nextRequestAt - Date.now();
    while (remaining > 0) {
      await wait(remaining, undefined, { signal });
      remaining = nextRequestAt - Date.now();
    }
    signal?.throwIfAborted();
    nextRequestAt = Date.now() + requestIntervalMs;
  }

  async function fetchPaths(origin, destination, { policy, waypoints, areas }, plateNumber, signal) {
    if (requestRoutes) return requestRoutes({ origin, destination, policy, waypoints, areas, plateNumber, signal });
    const parameters = {
      key: apiKey, from: formatTencentPoint(origin), to: formatTencentPoint(destination),
      policy, get_mp: '1',
    };
    if (waypoints.length) parameters.waypoints = waypoints.join(';');
    if (areas.length) parameters.avoid_polygons = areas.join('|');
    if (plateNumber) {
      parameters.plate_number = plateNumber;
      if (plateNumber.length === 8) parameters.cartype = '1';
    }

    let result;
    try {
      const response = await fetchImpl(makeURL(tencentDrivingUrl, parameters), requestOptions(signal));
      if (!response.ok) throw new Error('HTTP error');
      result = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (error.name === 'TimeoutError') throw new RouteError(504, 'PROVIDER_TIMEOUT', '腾讯地图算路请求超时。');
      throw new RouteError(502, 'PROVIDER_UNAVAILABLE', '无法读取腾讯地图算路响应。');
    }
    const status = String(result?.status);
    if (status === '377' || (status === '333' && waypoints.length)) return [];
    if (status === '120') throw new RouteError(429, 'TENCENT_RATE_LIMIT', '腾讯地图请求过于频繁，请稍后再试。');
    if (status === '121') throw new RouteError(429, 'TENCENT_DAILY_QUOTA', '腾讯地图驾车算路的 Key 日配额已达上限。');
    if (status !== '0') {
      const code = /^\d+$/.test(result?.status) ? result.status : 'UNKNOWN';
      throw new RouteError(502, 'PROVIDER_REJECTED', `腾讯地图算路失败（${code}）。`);
    }
    const routes = result.result?.routes;
    if (Array.isArray(routes)) return routes.map(parseTencentPath);
    throw new RouteError(502, 'INVALID_PROVIDER_ROUTE', '腾讯地图算路响应缺少路线列表。');
  }

  async function planWholeRoutes(origin, destination, plate, {
    signal, onProgress, allowPreview, manualWaypoints = [], useAvoidanceAreas, preparedPoints, exploreSegments = false, exploreParallelLinks = false, joinVerifiedSegments = false,
  }) {
    let requests = 0;
    const candidates = new Map();
    const providerParts = new Map();
    function retainPart(route, startsTrip, endsTrip) {
      if (!joinVerifiedSegments || plate || route.restriction === 1 || route.coordinates.length < 2) return;
      const key = route.coordinates.map(formatPoint).join(';');
      const previous = providerParts.get(key);
      providerParts.set(key, { route, startsTrip: Boolean(startsTrip || previous?.startsTrip),
        endsTrip: Boolean(endsTrip || previous?.endsTrip) });
    }
    const confirmedPoints = new Map();
    const seedPoints = useAvoidanceAreas ? preparedPoints.map((point) => ({
      point, distance: distanceToSegment(point, origin, destination),
    })).filter(({ point, distance }) => validPoint(point) && distance <= avoidanceRadiusMeters
      && !cameraBearings(point).length
      && !['main', 'side'].includes(roadClass(`${point.name ?? ''} ${point.tags ?? ''}`)))
      .sort((a, b) => a.distance - b.distance).map(({ point }) => point) : [];
    const match = (route) => nearbyPoints(route.coordinates, route.roadClasses, exploreSegments ? preciseReviewRadiusMeters : 0, exploreSegments, route.roadNames)
      .filter(point => exploreSegments || point.directionMatch === 'same' || point.directionMatch === 'unknown');
    const compareCandidates = (a, b) => (exploreSegments ? 0 : Number(a.hasSameDirectionBlocker) - Number(b.hasSameDirectionBlocker))
      || a.blockers.length - b.blockers.length
      || Number(b.route.restriction === 0) - Number(a.route.restriction === 0)
      || (a.route.durationSeconds ?? Infinity) - (b.route.durationSeconds ?? Infinity)
      || (a.route.distanceMeters ?? Infinity) - (b.route.distanceMeters ?? Infinity);
    const bestCandidate = () => [...candidates.values()].sort(compareCandidates)[0];
    // For duplicate geometry, favor an explicit check and retain a known restriction.
    const restrictionEvidence = (route) => route.restriction === 1 ? 2 : Number(route.restriction === 0);
    const integration = { shortRequests: 0, shortReturned: 0, shortPassed: 0,
      wholeRequests: 0, wholeReturned: 0, wholeKept: 0, wholePassed: 0 };
    const triedAreaSets = new Set();
    function selectAreas(waypointKey, skipAreas) {
      const pool = new Map();
      for (const point of [...confirmedPoints.values(), ...seedPoints]) {
        pool.set(formatTencentPoint(point), point);
      }
      const background = [...pool.keys()];
      if (skipAreas) return { submittedAreas: new Map(), pool };
      if (!prioritizeBestBlockers || !useAvoidanceAreas) {
        return { submittedAreas: new Map([...pool].slice(0, avoidanceAreaLimit)
          .map(([center, point]) => [center, avoidanceArea(point)])), pool };
      }
      const ranked = [...candidates.values()].sort(compareCandidates);
      const focusGroups = ranked.map(candidate => [...new Set(candidate.blockers
        .map(formatTencentPoint).filter(center => pool.has(center)))].slice(0, avoidanceAreaLimit))
        .filter(group => group.length);
      if (!focusGroups.length) focusGroups.push(background.slice(0, avoidanceAreaLimit));

      for (const focus of focusGroups) {
        const combined = [...new Set([...focus, ...background])].slice(0, avoidanceAreaLimit);
        const halfSizes = exploreSegments ? [40, 70, 110, 20] : [avoidanceHalfSizeMeters, 6, 13];
        for (const halfSize of halfSizes) {
          for (const centers of [combined, focus]) {
            const submittedAreas = new Map(centers.map(center => [
              center, avoidanceArea(pool.get(center), focus.includes(center) ? halfSize : avoidanceHalfSizeMeters),
            ]));
            const signature = waypointKey + ':' + [...submittedAreas.values()].sort().join('|');
            if (triedAreaSets.has(signature)) continue;
            triedAreaSets.add(signature);
            return { submittedAreas, pool, focusSizeMeters: halfSize * 2 };
          }
        }
      }
    }

    async function query(policy, waypointPoints, skipAreas = false, verifiedLeg = []) {
      const waypoints = waypointPoints.map(formatTencentPoint);
      signal?.throwIfAborted();
      const selection = selectAreas(waypoints.join(';'), skipAreas);
      if (!selection) return false;
      const { submittedAreas, pool: areasByCenter, focusSizeMeters } = selection;
      const areas = [...submittedAreas.values()];
      if (useAvoidanceAreas) await onProgress?.({ stage: 'avoidance-request', attempt: requests + 1,
        areaCount: areas.length, overflowCount: areasByCenter.size - areas.length,
        submittedCenters: [...submittedAreas.keys()], focusSizeMeters });
      await waitForRequestSlot(signal);
      requests++;
      const routes = await fetchPaths(origin, destination, { policy, waypoints, areas }, plate, signal);
      if (verifiedLeg.length && routes.length) integration.wholeReturned++;
      let keptLeg = false, passed = false;
      for (const route of routes) {
        if (routeConnects(route.coordinates, origin, destination, 35)) retainPart(route, true, true);
        if (waypointPoints.length && (!visitsWaypointsInOrder(route.coordinates, waypointPoints, exploreSegments ? 60 : 25)
          || !routeConnects(route.coordinates, origin, destination, 35))) continue;
        if (verifiedLeg.length && !visitsWaypointsInOrder(route.coordinates, verifiedLeg, 25)) continue;
        const blockers = match(route).map((point) => {
          if (!useAvoidanceAreas) return point;
          const center = formatTencentPoint(point);
          const submitted = submittedAreas.get(center);
          const roadConfirmed = !['main', 'side'].includes(point.pointRoadClass)
            || point.routeRoadClass === point.pointRoadClass || point.routeRoadClass === 'both';
          if (roadConfirmed || exploreSegments) confirmedPoints.set(point.id, point);
          const avoidanceStatus = submitted
            ? (routeIntersectsArea(route.coordinates, submitted) ? 'intersects' : 'outside')
            : areasByCenter.has(center) ? 'overflow' : roadConfirmed ? 'new' : 'road-unconfirmed';
          return { ...point, avoidanceStatus };
        });
        keptLeg = true;
        passed ||= !blockers.length;
        const signature = route.coordinates.map(formatPoint).join(';');
        const previous = candidates.get(signature);
        const hasSameDirectionBlocker = blockers.some((point) => point.directionMatch === 'same');
        const candidate = { route, blockers, attempt: requests, hasSameDirectionBlocker };
        if (!previous || (hasSameDirectionBlocker && !previous.hasSameDirectionBlocker)
          || (hasSameDirectionBlocker === previous.hasSameDirectionBlocker
            && (restrictionEvidence(route) > restrictionEvidence(previous.route)
              || (route.restriction === previous.route.restriction && compareCandidates(candidate, previous) < 0)))) {
          candidates.set(signature, candidate);
        }
        const best = bestCandidate();
        await report(route, blockers, { kind: 'initial', hasSameDirectionBlocker, allPoints: exploreSegments,
          bestRoute: !exploreSegments && best.hasSameDirectionBlocker ? undefined : best.route });
      }
      if (verifiedLeg.length) {
        if (keptLeg) integration.wholeKept++;
        if (passed) integration.wholePassed++;
      }
      if (!routes.length) await onProgress?.({ stage: 'initial-empty', attempt: requests });
      return true;
    }
    async function report(route, blockers, exploration) {
      await onProgress?.({ stage: exploration.kind === 'initial' ? 'exploring' : exploration.kind, attempt: requests, route, blockers, exploration });
      signal?.throwIfAborted();
    }
    const triedDetours = new Set();
    const detourAttempts = new Map();
    const triedConnections = new Set();
    let parallelRequests = 0, parallelPassed = 0, partialLinks = 0, clusterRequests = 0;
    async function integrateSegment(connectionStyle) {
      const parallel = Boolean(connectionStyle);
      const best = bestCandidate();
      if (!best || requests + 2 > initialRequestCount) return false;
      const progress = point => {
        const index = point.segmentIndex;
        const coordinates = best.route.coordinates;
        return index - 1 + projectToSegment(point, coordinates[index - 1], coordinates[index]).fraction;
      };
      const blockers = [...best.blockers].sort((a, b) => progress(b) - progress(a));
      function* choices() {
        if (connectionStyle === 'cluster') {
          yield* clusterDetours(best.route, blockers);
          return;
        }
        for (const blocker of blockers) {
          for (const anchors of segmentDetours(best.route, blocker, { expanded: exploreParallelLinks, connectionStyle })) {
            if (anchors.length === (parallel ? 4 : 3)) yield { anchors, blockedIds: new Set([blocker.id]) };
          }
        }
      }
      for (const { anchors, blockedIds } of choices()) {
        if (!anchors.every(validPoint)) continue;
        const signature = anchors.map(formatPoint).join(';');
        if (triedConnections.has(signature)) continue;
        triedConnections.add(signature);
        const entry = anchors[0], exit = anchors.at(-1), middle = anchors.slice(1, -1);
        const policy = 'LEAST_TIME,AVOID_HIGHWAY';
        await onProgress?.({ stage: 'segment-integration', attempt: requests + 1, parallel, connectionStyle });
        await waitForRequestSlot(signal);
        requests++;
        integration.shortRequests++;
        if (parallel) parallelRequests++;
        if (connectionStyle === 'cluster') clusterRequests++;
        const shortRoutes = await fetchPaths(entry, exit, {
          policy, waypoints: middle.map(formatTencentPoint), areas: [],
        }, plate, signal);
        if (shortRoutes.length) integration.shortReturned++;
        for (const route of shortRoutes) {
          if (routeConnects(route.coordinates, entry, exit, 60)) retainPart(route, false, false);
        }
        const maxLength = distanceToSegment(entry, exit, exit) * 3 + 120;
        const viable = shortRoutes
          .filter(route => routeConnects(route.coordinates, entry, exit, 60)
            && visitsWaypointsInOrder(route.coordinates, middle, 60)
            && routeLength(route.coordinates) <= maxLength)
          .map(route => ({ route, blockers: match(route) }));
        const clean = viable.find(candidate => !candidate.blockers.length);
        const partial = exploreParallelLinks && !clean
          ? viable.find(candidate => candidate.blockers.length === 1
            && !blockedIds.has(candidate.blockers[0].id))
          : undefined;
        const leg = (clean ?? partial)?.route;
        if (!leg) return true;
        if (clean) {
          integration.shortPassed++;
          if (parallel) parallelPassed++;
        } else {
          partialLinks++;
        }

        const { coordinates } = leg;
        const length = routeLength(coordinates);
        const sample = distance => moveAlongRoute(coordinates, 1, coordinates[0], distance);
        const waypoints = [coordinates[0], sample(length / 3), sample(length * 2 / 3), coordinates.at(-1)];
        if (!waypoints.every(validPoint)) return true;
        const checkpoints = [coordinates[0]];
        for (let distance = 50; distance < length; distance += 50) checkpoints.push(sample(distance));
        checkpoints.push(coordinates.at(-1));
        const previousKept = integration.wholeKept;
        integration.wholeRequests++;
        await query(policy, waypoints, true, checkpoints);
        if (exploreParallelLinks && integration.wholeKept === previousKept && requests < initialRequestCount) {
          // Pin the sharpest bends on the actual provider-returned short
          // route, where evenly spaced anchors may miss a junction.
          const turns = [];
          for (let i = 1; i < coordinates.length - 1; i++) {
            const incoming = segmentBearing(coordinates[i - 1], coordinates[i]);
            const outgoing = segmentBearing(coordinates[i], coordinates[i + 1]);
            if (incoming === null || outgoing === null) continue;
            const change = Math.abs((outgoing - incoming + 540) % 360 - 180);
            if (change >= 25) turns.push({ i, change });
          }
          const turnsInOrder = turns.sort((a, b) => b.change - a.change).slice(0, 2)
            .map(turn => turn.i).sort((a, b) => a - b).map(i => coordinates[i]);
          const retry = [coordinates[0], ...turnsInOrder, coordinates.at(-1)];
          integration.wholeRequests++;
          await query('LEAST_TIME', retry, true, checkpoints);
        }
        if (joinVerifiedSegments && !plate && bestCandidate()?.blockers.length && length >= 100
          && requests + 2 <= initialRequestCount) {
          // Ask each end of the journey to overlap the confirmed local road.
          // A connector only becomes usable where the responses share geometry.
          const approaches = [
            { from: origin, to: sample(length * 0.65), via: waypoints[0], startsTrip: true },
            { from: sample(length * 0.35), to: destination, via: waypoints.at(-1), endsTrip: true },
          ];
          for (const { from, to, via, startsTrip, endsTrip } of approaches) {
            if (![from, to, via].every(validPoint)) continue;
            await onProgress?.({ stage: 'segment-approach', attempt: requests + 1 });
            await waitForRequestSlot(signal);
            requests++;
            const paths = await fetchPaths(from, to, { policy, waypoints: [formatTencentPoint(via)], areas: [] }, plate, signal);
            for (const route of paths) {
              if (routeConnects(route.coordinates, from, to, 35)) retainPart(route, startsTrip, endsTrip);
            }
          }
        }
        return true;
      }
      return false;
    }

    function nextDetour(preferBest) {
      const targets = new Map();
      for (const candidate of [...candidates.values()].sort(compareCandidates).slice(0, 6)) {
        for (const blocker of candidate.blockers.slice(0, 3)) {
          const direction = Math.round(blocker.roadBearing / 30);
          const key = formatPoint(blocker) + ':' + direction;
          if (!targets.has(key)) targets.set(key, { candidate, blocker });
        }
      }
      // Give the lowest-hit candidates the first turn, then spread requests
      // across distinct problem segments so one junction cannot use all slots.
      const ranked = [...targets];
      if (!preferBest) ranked.sort(([a], [b]) =>
        (detourAttempts.get(a) ?? 0) - (detourAttempts.get(b) ?? 0));
      for (const [key, { candidate, blocker }] of ranked) {
        for (const detour of segmentDetours(candidate.route, blocker, { expanded: exploreParallelLinks })) {
          if (!detour.every(validPoint)) continue;
          const signature = detour.map(formatPoint).join(';');
          if (triedDetours.has(signature)) continue;
          triedDetours.add(signature);
          detourAttempts.set(key, (detourAttempts.get(key) ?? 0) + 1);
          return detour;
        }
      }
    }
    for (let index = 0; index < initialRequestCount && requests < initialRequestCount; index++) {
      const policy = initialExplorationPolicies[index % initialExplorationPolicies.length];
      if (exploreSegments) {
        const strategies = ['parallel', 'early', 'cluster', 'late', 'across', 'cluster', undefined];
        const connectionStyle = exploreParallelLinks ? strategies[Math.floor(index / 4) % strategies.length] : undefined;
        const integrated = index >= 3 && index % 4 === 3
          && (await integrateSegment(connectionStyle) || (connectionStyle && await integrateSegment()));
        if (!integrated && (index % 3 !== 0 || !await query(policy, []))) {
          const detour = nextDetour(index % 2 === 0);
          if (detour) {
            await onProgress?.({ stage: 'segment-detour', waypoints: detour });
            const tryLocalRoads = index % 3 === 2;
            if (!await query(tryLocalRoads ? 'LEAST_TIME,AVOID_HIGHWAY' : policy, detour, tryLocalRoads)) continue;
          } else if (!await query(policy, [])) break;
        }
      } else if (!await query(policy, manualWaypoints)) break;
      await onProgress?.({ stage: 'initial-request', attempt: requests, initialCompleted: requests,
        initialTotal: initialRequestCount, candidateCount: candidates.size });
      signal?.throwIfAborted();
      const best = bestCandidate();
      if (prioritizeBestBlockers && useAvoidanceAreas && best && !best.blockers.length
        && (!plate || best.route.restriction === 0)) break;
    }
    if (integration.shortRequests) await onProgress?.({
      stage: 'integration-summary', ...integration,
      ...(exploreParallelLinks && { parallelRequests, parallelPassed, partialLinks, clusterRequests }),
    });
    let best = bestCandidate();
    if (joinVerifiedSegments && !plate && allowPreview && best?.blockers.length && providerParts.size > 1) {
      await onProgress?.({ stage: 'local-assembly', count: providerParts.size });
      signal?.throwIfAborted();
      const assembled = joinProviderRoutes([...providerParts.values()], match);
      if (assembled && routeConnects(assembled.coordinates, origin, destination, 35) && !match(assembled).length) {
        best = { route: assembled, blockers: [], attempt: requests, hasSameDirectionBlocker: false, assembled: true };
      }
    }
    if (!best) throw new RouteError(422, 'NO_ROUTE', manualWaypoints.length
      ? '腾讯未返回符合接点与途经顺序的驾车短段。' : '没有可用候选路线。');
    const { route, blockers } = best;
    if (exploreSegments && blockers.length) {
      await report(route, blockers, { kind: 'rejected', sourceAttempt: best.attempt, allPoints: exploreSegments });
      throw new RouteError(422, 'POINTS_REMAIN', `探索结束，最佳候选沿线 35 米内仍有 ${blockers.length} 个需避让点位，未通过。`);
    }
    if (best.hasSameDirectionBlocker) {
      await report(route, blockers, { kind: 'rejected', sourceAttempt: best.attempt });
      throw new RouteError(422, 'NO_SAME_DIRECTION_CLEAR_ROUTE', '没有合格路线：所有候选均命中同向点位。');
    }
    const restrictionCounts = { clear: 0, restricted: 0, unknown: 0 };
    for (const candidate of candidates.values()) {
      const restriction = candidate.route.restriction;
      restrictionCounts[restriction === 0 ? 'clear' : restriction === 1 ? 'restricted' : 'unknown']++;
    }
    await report(route, blockers, { kind: 'selected', sourceAttempt: best.attempt, restrictionCounts });
    const verified = !blockers.length && route.restriction === 0;
    if (!verified && !allowPreview) throw new RouteError(422, 'NO_UNRESTRICTED_ROUTE', '算路结束，所选路线仍有待核验项。');
    const matchedPoints = new Map(blockers.map((point) => [point.id, point]));
    const routePointReview = includePointReview
      ? nearbyPoints(route.coordinates, route.roadClasses, preciseReviewRadiusMeters, false, route.roadNames).map((point) => {
        const matched = matchedPoints.get(point.id);
        return matched ? { ...matched, matched: true } : { ...point, matched: false };
      }) : undefined;
    return { provider: 'tencent', coordinateSystem: 'GCJ-02', optimizationMode: best.assembled ? 'verified-segments' : 'whole-route', routePointReview,
      requestCount: requests, initialRequestCount, route, blockerCount: blockers.length,
      ...(!verified && { preview: { nearbyPointCount: blockers.length } }) };
  }

  return async function planRoute(input, { signal, onProgress } = {}) {
    const { origin, destination, plateNumber = '', waypoints = [] } = input ?? {};
    if (input?.coordinateSystem !== 'GCJ-02' || !validPoint(origin) || !validPoint(destination)
      || formatPoint(origin) === formatPoint(destination)) {
      throw new RouteError(400, 'INVALID_ROUTE_REQUEST', '请提供不同的起终点和 GCJ-02 坐标系。');
    }
    if (!Array.isArray(waypoints) || waypoints.length > 4 || !waypoints.every(validPoint)) {
      throw new RouteError(400, 'INVALID_WAYPOINTS', '请提供最多四个有效的 GCJ-02 途经点。');
    }
    const plate = typeof plateNumber === 'string' ? plateNumber.trim().toUpperCase() : null;
    if (plate === null || (plate && !/^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-Z][A-Z0-9]{5,6}$/.test(plate))) {
      throw new RouteError(400, 'INVALID_PLATE', '请输入有效的大陆小客车车牌号。');
    }
    if (!apiKey && !requestRoutes) {
      throw new RouteError(503, 'MISSING_TENCENT_KEY', '请配置腾讯地图 WebService API Key。');
    }

    signal?.throwIfAborted();
    const preparation = prepareReviewPoints(cameras, origin, destination);
    await onProgress?.({ stage: 'prepared', attempt: 0, ...preparation });
    signal?.throwIfAborted();

    return planWholeRoutes(origin, destination, plate, {
      signal, onProgress,
      manualWaypoints: waypoints,
      exploreSegments: input.exploreSegments === true && !waypoints.length,
      exploreParallelLinks: input.exploreParallelLinks === true,
      joinVerifiedSegments: input.joinVerifiedSegments === true && !waypoints.length,
      useAvoidanceAreas: input.useAvoidanceAreas === true && !waypoints.length,
      preparedPoints: preparation.points,
      allowPreview: (!plate || includePointReview) && input.allowUnverifiedPreview === true,
    });
  };
}
