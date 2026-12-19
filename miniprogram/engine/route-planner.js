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

function ringRoadName(text) {
  return text.replace(/[\s\p{Cf}]/gu, '').match(/^[东西南北]?([二三四五六]环)(?:路)?(?:主路|辅路)?$/)?.[1];
}

function pointRingRoad(camera) {
  const label = `${camera.name ?? ''} ${camera.tags ?? ''}`.replace(/[\s\p{Cf}]/gu, '');
  if (/不是|不在|不含|非|桥下|高架下|地下|隧道|人行|过街|辅路|主辅|匝道|入口|出口|引桥|上桥|下桥|附近|旁|待确认|待定|不详|未知|不确定|疑似/.test(label)) return null;
  const match = label.match(/^[东西南北]?([二三四五六]环)(?:路)?/);
  if (!match || /^[内外]/.test(label.slice(match[0].length))) return null;
  const rings = new Set([...label.matchAll(/([二三四五六]环)/g)].map(match => match[1]));
  return rings.size === 1 ? match[1] : null;
}

function isDifferentNamedRoad(camera, routeRoad, pointRoadName) {
  const label = `${camera.name ?? ''} ${camera.tags ?? ''}`;
  if (!routeRoad || /无名|未命名|匝道|连接线/.test(routeRoad)) return false;
  if (pointRoadName) {
    const ring = ringRoadName(routeRoad);
    if (ring) return ring !== pointRoadName || roadClass(routeRoad) === 'side';
    if (!/高速|国道|快速路|环/.test(routeRoad) && /[路街道巷]/.test(routeRoad)) return true;
  }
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

// OSM layer describes relative ordering, not height. Preserve it separately
// from the structure: a ramp or a positive layer alone does not prove a bridge.
function roadLevel(tags) {
  const ramp = /_link$/.test(tags.highway);
  const raw = tags.layer;
  const layer = /^-?\d+$/.test(String(raw)) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  const bridge = /^(yes|true|1|viaduct)$/.test(tags.bridge);
  const tunnel = /^(yes|true|1)$/.test(tags.tunnel);
  const surface = tags.location === 'surface';
  if (!ramp && raw == null && !tags.bridge && !tags.tunnel && !tags.location) return null;
  let kind = 'unknown';
  const inconsistent = (raw != null && layer === null)
    || (tags.bridge && !bridge && tags.bridge !== 'no')
    || (tags.tunnel && !tunnel && tags.tunnel !== 'no')
    || (bridge && tunnel) || (surface && (bridge || tunnel || (layer != null && layer !== 0)));
  if (!inconsistent) {
    if (bridge && (layer == null || layer > 0) && tags.location !== 'underground') kind = 'bridge';
    else if (tunnel && (layer == null || layer < 0) && tags.location !== 'overground') kind = 'tunnel';
    else if (!bridge && !tunnel && (surface || layer === 0) && tags.location !== 'underground') kind = 'surface';
  }
  return {kind, layer, ramp};
}

const levelNames = {bridge:'桥上或高架', tunnel:'隧道', surface:'地面', below:'桥下', unknown:'层级未知'};

function pointLevel(camera) {
  const label = (camera.name || '') + ' ' + (camera.tags || '');
  // A nearby landmark, pedestrian underpass or approach is not the camera's level.
  if (/待确认|不详|未知|不确定|疑似|人行|行人|过街|入口|出口|引桥|上下桥|桥上桥下|隧道[东西南北口外前后]|桥下[匝辅]道|上桥|下桥/.test(label)) return 'unknown';
  const below = /桥下|高架下/.test(label);
  const bridge = /桥上|高架(?!下)/.test(label);
  const tunnel = /隧道|地下道路|地下隧道|地下车道/.test(label);
  const surface = /地面道路|地面路|地面层|平层道路/.test(label);
  if (Number(below) + Number(bridge) + Number(tunnel) + Number(surface) !== 1) return 'unknown';
  return below ? 'below' : bridge ? 'bridge' : tunnel ? 'tunnel' : 'surface';
}

function differentLevel(point, road, direction, pointLayer = null) {
  if (point === 'unknown' || !road || !['bridge','surface','tunnel'].includes(road.kind)) return false;
  if (road.layer != null && (!Number.isSafeInteger(road.layer) ||
      (road.kind === 'bridge' && road.layer <= 0) || (road.kind === 'tunnel' && road.layer >= 0)
      || (road.kind === 'surface' && road.layer !== 0))) return false;
  // "Under the bridge" may itself be a ramp on a lower deck. Only rule out
  // a transverse, explicitly tagged first deck, never an entire interchange.
  if (point === 'below') {
    return road.kind === 'bridge' && road.layer === 1 && !road.ramp && direction === 'crossing';
  }
  return point !== road.kind || (pointLayer != null && road.layer != null && pointLayer !== road.layer);
}

function indexPoints(cameras, roads = [], contextPoints) {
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
    cells.get(key).push({ camera, pointLevel:pointLevel(camera), bearingsForCamera: cameraBearings(camera),
      pointRoadClass: roadClass(`${camera.name ?? ''} ${camera.tags ?? ''}`) });
  }

  function* near(start, end) {
    const longitudeScale = metersPerDegree * Math.cos(Math.max(Math.abs(start.latitude), Math.abs(end.latitude)) * Math.PI / 180);
    const marginDegrees = Math.max(0.0005, preciseReviewRadiusMeters / longitudeScale);
    const west = Math.max(minX, cell(Math.min(start.longitude, end.longitude) - marginDegrees));
    const east = Math.min(maxX, cell(Math.max(start.longitude, end.longitude) + marginDegrees));
    const south = Math.max(minY, cell(Math.min(start.latitude, end.latitude) - marginDegrees));
    const north = Math.min(maxY, cell(Math.max(start.latitude, end.latitude) + marginDegrees));
    for (let x = west; x <= east; x++) {
      for (let y = south; y <= north; y++) {
        yield* cells.get(`${x},${y}`) ?? [];
      }
    }
  }

  const pointRoads = new Map();
  for (const road of roads) {
    for (const entry of near(road.from, road.to)) {
      const gap = distanceToSegment(entry.camera, road.from, road.to);
      if (gap > preciseReviewRadiusMeters) continue;
      if (!pointRoads.has(entry.camera.id)) pointRoads.set(entry.camera.id, []);
      pointRoads.get(entry.camera.id).push({road, gap});
    }
  }
  const covered = contextPoints && new Set(contextPoints.map(point => `${point.longitude},${point.latitude}`));
  for (const entries of cells.values()) {
    for (const entry of entries) {
      entry.pointLayer = null;
      entry.pointRoadName = null;
      entry.pointLevelSource = entry.pointLevel === 'unknown' ? 'unknown' : 'label';
      if (covered && !covered.has(`${entry.camera.longitude},${entry.camera.latitude}`)) continue;
      const label = `${entry.camera.name ?? ''} ${entry.camera.tags ?? ''}`.replace(/[\s\p{Cf}]/gu, '');
      const pointRing = pointRingRoad(entry.camera);
      const knownName = road => {
        const name = road.name.replace(/[\s\p{Cf}]/gu, '');
        return name.length >= 2 && !/无名|未命名|匝道|连接线/.test(name);
      };
      const named = road => {
        const name = road.name.replace(/[\s\p{Cf}]/gu, '');
        return knownName(road) && (label.includes(name) || (pointRing && ringRoadName(name) === pointRing
          && road.kind === 'main' && !road.level?.ramp));
      };
      let candidates = (pointRoads.get(entry.camera.id) ?? []).filter(({road}) => {
        const direction = directionFor(entry.bearingsForCamera, segmentBearing(road.from, road.to));
        return direction !== 'crossing' && !(['main', 'side'].includes(entry.pointRoadClass)
          && ['main', 'side'].includes(road.kind) && entry.pointRoadClass !== road.kind);
      });
      if (!candidates.some(({road, gap}) => named(road)
          && gap <= (entry.bearingsForCamera.length ? directionalMatchRadiusMeters : unknownDirectionMatchRadiusMeters))) continue;
      // Unnamed or untagged alternatives remain ambiguous; never pick a deck by distance alone.
      candidates = candidates.filter(({road}) => !knownName(road) || named(road));
      if (pointRing && candidates.every(({road}) => ringRoadName(road.name) === pointRing
          && road.kind === 'main' && !road.level?.ramp)) {
        entry.pointRoadName = pointRing;
        entry.pointRoadClass = 'main';
      }
      if (entry.pointLevel !== 'unknown') continue;
      const level = candidates[0].road.level;
      if (!level || !['bridge', 'tunnel', 'surface'].includes(level.kind)
          || candidates.some(({road}) => !road.level || road.level.kind !== level.kind
            || road.level.layer !== level.layer || road.level.ramp)) continue;
      entry.pointLevel = level.kind;
      entry.pointLayer = level.layer;
      entry.pointLevelSource = 'road';
    }
  }

  function nearbyPoints({coordinates, roadClasses = [], roadNames = [], roadLevels = []}, onlyBlockers, stopAfterFirst = false) {
    if (!cells.size) return stopAfterFirst ? false : [];
    const matches = stopAfterFirst ? null : new Map();
    // Covers the point matching distance at every latitude in the dataset.
    for (let i = 1; i < coordinates.length; i++) {
      const start = coordinates[i - 1];
      const end = coordinates[i];
      const roadBearing = segmentBearing(start, end);
      if (roadBearing === null) continue;
      for (const { camera, bearingsForCamera, pointRoadClass, pointRoadName, pointLevel, pointLayer, pointLevelSource } of near(start, end)) {
        const distanceMeters = distanceToSegment(camera, start, end);
        const halfWidth = bearingsForCamera.length ? directionalMatchRadiusMeters : unknownDirectionMatchRadiusMeters;
        if (distanceMeters > preciseReviewRadiusMeters) continue;
        const routeRoadClass = roadClasses[i] ?? 'unknown';
        const roadMismatch = (['main', 'side'].includes(pointRoadClass) && ['main', 'side'].includes(routeRoadClass)
          && pointRoadClass !== routeRoadClass) || isDifferentNamedRoad(camera, roadNames[i], pointRoadName);
        const directionMatch = directionFor(bearingsForCamera, roadBearing);
        const level = roadLevels[i];
        const levelMismatch = differentLevel(pointLevel, level, directionMatch, pointLayer);
        if (onlyBlockers && (directionMatch === 'opposite' || roadMismatch || levelMismatch)) continue;
        if (stopAfterFirst) return true;
        const previous = matches.get(camera.id);
        if (previous && distanceMeters >= previous.distanceMeters) continue;
        const reasons = [];
        if (levelMismatch) reasons.push(`道路层级不同（点位为${levelNames[pointLevel]}${pointLayer == null ? '' : ` 层级${pointLayer}`}，路线为${levelNames[level.kind]}${level.layer == null ? '' : ` 层级${level.layer}`}）`);
        if (distanceMeters > halfWidth) reasons.push(`距线路超过匹配阈值 ${halfWidth} 米`);
        if (roadMismatch) reasons.push('点位与路线不在同一条道路或主辅路');
        if (directionMatch === 'opposite') reasons.push('数据标注为反向');
        if (directionMatch === 'crossing') reasons.push('数据标注方向与路段交叉');
        matches.set(camera.id, { ...camera, distanceMeters, directionMatch, roadBearing, segmentIndex: i,
          pointRoadClass, pointRoadName, routeRoadClass, pointLevel, pointLayer, pointLevelSource,
          routeLevel:level?.kind ?? 'unknown', reasons });
      }
    }
    if (stopAfterFirst) return false;
    return [...matches.values()].sort((a, b) => a.distanceMeters - b.distanceMeters);
  }
  nearbyPoints.context = route => {
    const context = new Set();
    const cameras = nearbyPoints(route, false);
    const points = cameras.map(({longitude, latitude}) => ({longitude, latitude}));
    for (const camera of cameras) {
      for (const {road} of pointRoads.get(camera.id) ?? []) context.add(road);
    }
    return {points, roads: [...context]};
  };
  return nearbyPoints;
}

function createPointReviewer(cameras, roads) {
  const base = indexPoints(cameras, roads);
  const hasRoads = roads !== undefined;
  const indexes = new WeakMap();
  const pointsFor = route => {
    if (hasRoads || !route.roadContext) return base;
    if (!indexes.has(route)) indexes.set(route, indexPoints(cameras, route.roadContext.roads, route.roadContext.points));
    return indexes.get(route);
  };
  const nearbyPoints = (route, ...options) => pointsFor(route)(route, ...options);
  const review = route => nearbyPoints(route, true);
  review.hasBlocker = route => nearbyPoints(route, true, true);
  review.context = route => pointsFor(route).context(route);
  review.inspect = route => {
    const matched = new Map(review(route).map(point => [point.id, point]));
    return nearbyPoints(route, false)
      .map(point => {
        const isMatched = matched.has(point.id);
        // A closer crossing on another deck must not hide a same-level hit.
        if (isMatched) point = matched.get(point.id);
        const exclusion = point.reasons.find(reason => /道路层级不同|反向|不在同一条道路/.test(reason));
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
    // At a corner the outgoing segment must face up, even on short links.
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

module.exports = { roadLevel, createPointReviewer, createRouteReplay, simulationSpeedMetersPerSecond };
