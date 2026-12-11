const metersPerDegree = 111_195;
const directionalMatchRadiusMeters = 10;
const unknownDirectionMatchRadiusMeters = 12;
const preciseReviewRadiusMeters = 35;
const cellSize = 0.01;
const directionToleranceDegrees = 40;
const bearings = { 北: 0, 东北: 45, 东: 90, 东南: 135, 南: 180, 西南: 225, 西: 270, 西北: 315 };

function validPoint(point) {
  return Number.isFinite(point?.longitude) && Math.abs(point.longitude) <= 180
    && Number.isFinite(point?.latitude) && Math.abs(point.latitude) <= 85;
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

function createPointReviewer(cameras) {
  const nearbyPoints = indexPoints(cameras);
  const review = route => nearbyPoints(route.coordinates, route.roadClasses, preciseReviewRadiusMeters, true, route.roadNames);
  // Road search only needs to know whether an edge is blocked. Keep the full
  // ordered point list for final whole-route review and callers that display it.
  review.hasBlocker = route => nearbyPoints(route.coordinates, route.roadClasses,
    preciseReviewRadiusMeters, true, route.roadNames, true);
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

function createRouteReplay(coordinates, roadNames = [], roadClasses = []) {
  const stops = [], distances = [];
  let road;
  let length = 0;
  for (const [index, point] of coordinates.entries()) {
    const previous = stops[stops.length - 1];
    if (previous) {
      const step = distanceToSegment(point, previous.point, previous.point);
      if (step === 0) {
        distances.push(length);
        continue;
      }
      const name = roadNames[index]?.trim() || '';
      if (!road || road.name !== name) road = { name };
      length += step;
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
    if (distance >= length) return stops[stops.length - 1].point;
    const from = stops[index], to = stops[index + 1];
    const fraction = (distance - from.distance) / (to.distance - from.distance);
    return {
      latitude: from.point.latitude + (to.point.latitude - from.point.latitude) * fraction,
      longitude: from.point.longitude + (to.point.longitude - from.point.longitude) * fraction,
    };
  }

  function viewBearingAt(distance) {
    const bearing = segmentBearing(pointAt(distance - 18), pointAt(distance + 18));
    if (bearing !== null) return bearing;
    const index = segmentIndexAt(distance);
    return segmentBearing(stops[index].point, stops[index + 1].point);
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
    const previous = turns[turns.length - 1];
    if (previous && distance - previous.distance < (direction === previous.direction ? repeatSpacing : 14)) {
      if (magnitude <= previous.magnitude) return;
      turns.pop();
    }
    const nextRoad = stops[index + 1].road;
    const roadName = nextRoad === road ? '' : nextRoad.name;
    turns.push({ distance, direction, roadName, point, magnitude });
  }

  const turns = [];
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
      const last = stops[bend[bend.length - 1].index].distance;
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
        || stops[i].distance - stops[bend[bend.length - 1].index].distance > 35
        || stops[i].distance - stops[bend[0].index].distance > 150)) finishBend();
    if (Math.abs(change) < 42) bend.push({ index: i, change });
    else finishBend();
  }
  finishBend();
  turns.push(...wideTurns);
  turns.sort((a, b) => a.distance - b.distance);
  const turnPoints = turns.map(({ distance, direction, roadName, point }) => ({ distance, direction, roadName, point }));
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
  return { length, pointAt, viewBearingAt, turns: turnPoints };
}

const simulationSpeedMetersPerSecond = 50 / 3.6;

module.exports = { createPointReviewer, createRouteReplay, simulationSpeedMetersPerSecond };
