const metersPerDegree = 111_195;
// Spatial lookup only. Proximity never closes an edge.
const candidateSearchMeters = 80;
const cellSize = 0.01;
// Cardinal labels also occur on diagonal roads, especially near ramps.
const directionToleranceDegrees = 55;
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

function roadMismatch(point,kind,roadKind,name) {
  return (['main','side'].includes(kind) && ['main','side'].includes(roadKind) && kind !== roadKind)
    || isDifferentNamedRoad(point,name);
}

function cameraBearings(camera) {
  const tags = camera.tags?.replace(/[\s\p{Cf}]/gu, '') ?? '';
  const text = (tags === 'null' ? '' : tags) || camera.name?.replace(/[\s\p{Cf}]/gu, '') || '';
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
  // Compare axes, including the reverse of every label at a crossing.
  const change = Math.min(...bearingsForCamera.map(bearing => {
    const error = Math.abs((roadBearing - bearing + 540) % 360 - 180);
    return Math.min(error, 180-error);
  }));
  if (change <= directionToleranceDegrees) return 'same';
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
  return { distance: Math.hypot(x - t * dx, y - t * dy), fraction: t, side: (dx*y - dy*x) / (Math.sqrt(lengthSquared)||1) };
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
    const bearingsForCamera = cameraBearings(camera);
    const label = !camera.tags || camera.tags === 'null' ? camera.name : camera.tags;
    const both = /双向|双方向/.test(label || '') || bearingsForCamera.length > 1;
    cells.get(key).push({ camera, bearingsForCamera, both,
      pointRoadClass: roadClass(`${camera.name ?? ''} ${camera.tags ?? ''}`) });
  }

  return function nearbyPoints(coordinates, roadClasses = [], onlyCompatible = false, roadNames = [], stopAfterFirst = false, visit) {
    if (!cells.size) return stopAfterFirst ? false : [];
    const matches = stopAfterFirst || visit ? null : new Map();
    const compatible = !onlyCompatible && matches ? new Set() : null;
    // Covers the point matching distance at every latitude in the dataset.
    for (let i = 1; i < coordinates.length; i++) {
      const start = coordinates[i - 1];
      const end = coordinates[i];
      const roadBearing = segmentBearing(start, end);
      if (roadBearing === null) continue;
      const longitudeScale = metersPerDegree * Math.cos(Math.max(Math.abs(start.latitude), Math.abs(end.latitude)) * Math.PI / 180);
      const marginDegrees = Math.max(0.0005, candidateSearchMeters / longitudeScale);
      const west = Math.max(minX, cell(Math.min(start.longitude, end.longitude) - marginDegrees));
      const east = Math.min(maxX, cell(Math.max(start.longitude, end.longitude) + marginDegrees));
      const south = Math.max(minY, cell(Math.min(start.latitude, end.latitude) - marginDegrees));
      const north = Math.min(maxY, cell(Math.max(start.latitude, end.latitude) + marginDegrees));
      for (let x = west; x <= east; x++) {
        for (let y = south; y <= north; y++) {
          for (const { camera, bearingsForCamera, both, pointRoadClass } of cells.get(`${x},${y}`) ?? []) {
            const projection = projectToSegment(camera, start, end);
            const distanceMeters = projection.distance;
            if (distanceMeters > candidateSearchMeters) continue;
            const routeRoadClass = roadClasses[i] ?? 'unknown';
            const mismatch = roadMismatch(camera,pointRoadClass,routeRoadClass,roadNames[i]);
            const directionMatch = directionFor(bearingsForCamera, roadBearing);
            if (onlyCompatible && (directionMatch === 'crossing' || mismatch)) continue;
            if (visit) {
              // Preserve the original side as the anchor. A nearer opposing
              // carriageway may be a different road or a different level.
              const error = d => Math.abs((roadBearing-d+540)%360-180);
              const heading = bearingsForCamera.reduce((best,d) => best == null || error(d)<error(best)?d:best,null);
              const aligned = heading == null || error(heading) <= directionToleranceDegrees;
              visit(camera, projection, roadBearing, bearingsForCamera, both, pointRoadClass, heading, aligned);
              continue;
            }
            if (stopAfterFirst) return true;
            if (compatible && !mismatch && directionMatch!=='crossing') compatible.add(camera.id);
            const reasons = [];
            if (mismatch) reasons.push('点位与路线不在同一条道路或主辅路');
            if (directionMatch === 'crossing') reasons.push('数据标注方向与路段交叉');
            const previous = matches.get(camera.id);
            const preferMatch = !previous || distanceMeters < previous.distanceMeters;
            if (preferMatch) {
              matches.set(camera.id, { ...camera, distanceMeters, directionMatch, roadBearing, segmentIndex: i, pointRoadClass, routeRoadClass, reasons });
            }
          }
        }
      }
    }
    if (stopAfterFirst || visit) return false;
    const points = [...matches.values()].sort((a, b) => a.distanceMeters - b.distanceMeters);
    if (compatible) for (const point of points) {
      // Keep the nearest display position even if a different edge matched.
      point.matched = compatible.has(point.id);
      point.reviewReason = point.matched ? '待避让' : point.reasons[0] ?? '点位信息';
    }
    return points;
  };
}

function createPointReviewer(cameras) {
  const nearbyPoints = indexPoints(cameras);
  const review = route => nearbyPoints(route.coordinates, route.roadClasses, true, route.roadNames);
  // Geometry-only lookup for diagnostics and legacy callers. New plans use section IDs.
  review.hasBlocker = route => nearbyPoints(route.coordinates, route.roadClasses,
    true, route.roadNames, true);
  review.inspect = route => nearbyPoints(route.coordinates, route.roadClasses, false, route.roadNames);
  review.visitEdge = (edge, visit) => nearbyPoints([edge.from,edge.to], ['',edge.kind],
    true, ['',edge.name], false, visit);
  review.inspectPath = (route, bind) => {
    const points = review.inspect(route);
    if (bind) route.bindings = points.filter(p=>p.matched).map(bind).filter(Boolean);
    if (!route.bindings?.length) return points;
    const edges = new Set(route.directedEdges);
    const records = new Map(route.bindings.map(binding => [binding.id,binding]));
    for (const point of points) {
      if (!point.matched) continue;
      const record = records.get(point.id);
      if (!record || record.mode !== '双向' || record.keys.some(key => edges.has(key))) continue;
      const [lon,lat,name,tags] = record.source;
      if (lon !== point.longitude || lat !== point.latitude || name !== point.name || tags !== (point.tags ?? '')) continue;
      const bearings = cameraBearings(point);
      if (!record.targets.length || !record.targets.every(target => {
        if (!record.keys.includes(target.key) || roadMismatch(point,point.pointRoadClass,target.kind,target.name)) return false;
        const [from,to] = [target.from,target.to].map(([longitude,latitude])=>({longitude,latitude}));
        if (!validPoint(from) || !validPoint(to) || projectToSegment(point,from,to).distance > candidateSearchMeters) return false;
        return !bearings.length || directionFor(bearings,segmentBearing(from,to)) === 'same';
      })) continue;
      point.matched = false;
      point.reviewReason = '已避开匹配的有向路段（' + record.mode + '），距路线约' + Math.round(point.distanceMeters) + '米';
    }
    return points;
  };
  return review;
}

function createRouteReplay(coordinates, roadNames = [], roadClasses = [], context = {}) {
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

  // A short crossing between opposite carriageways is one decision. Detect
  // it before nearby turns are deduplicated, while both corners are visible.
  function crossesMedian(i) {
    const a = stops[i], b = stops[i+1], c = stops[i+2];
    if (!c || !a.road.name || c.road.name !== a.road.name || b.road.name === a.road.name
        || b.distance-a.distance < 4 || b.distance-a.distance > 25
        || a.distance < 6 || length-b.distance < 6) return false;
    const approach = segmentBearing(pointAt(a.distance-18),a.point);
    const across = segmentBearing(a.point,b.point);
    const exit = segmentBearing(b.point,pointAt(b.distance+18));
    if (approach === null || exit === null || across === null) return false;
    const first = (across-approach+540)%360-180, second = (exit-across+540)%360-180;
    return first*second > 0 && Math.abs(first) >= 50 && Math.abs(second) >= 50
      && Math.abs((exit-approach+540)%360-180) >= 155;
  }

  const turns = [];
  for (let i = 1; i < stops.length - 1; i++) {
    const stop = stops[i];
    if (crossesMedian(i)) {
      appendTurn(turns,i,180,32);
      turns[turns.length - 1].roadName = stop.road.name;
      turns[turns.length - 1].medianEnd = stops[i+1].distance;
      i++;
      continue;
    }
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
  const turnPoints = turns.map(({ magnitude, ...turn }) => turn);
  // Classify only the driven path. A plain street name is evidence of a
  // main carriageway only when paired with its own named frontage road.
  // Never change graph classes or camera matching to infer a voice cue.
  const sections = [];
  for (let i = 1; (roadNames.length || roadClasses.length) && i < distances.length; i++) {
    if (distances[i] === distances[i-1]) continue;
    const name = roadNames[i]?.trim() || '';
    const kind = /辅路$/.test(name) ? 'side' : /主路$/.test(name) ? 'main' : roadClasses[i];
    const last = sections[sections.length-1];
    if (last && last.name === name && last.kind === kind) last.end = distances[i];
    else sections.push({name, kind, start:distances[i-1], end:distances[i],
      stem:name.replace(/(?:辅路|主路)$/, '').trim()});
  }
  const paired = (side,main) => main && main.kind !== 'side' &&
    ((side.stem && side.stem === main.stem) || main.kind === 'main');
  const heading = (s, exit) => exit ? segmentBearing(pointAt(Math.max(s.start,s.end-20)),pointAt(s.end))
    : segmentBearing(pointAt(s.start),pointAt(Math.min(s.end,s.start+20)));
  function transition(from, to, target, offset = false) {
    const distance = from.end;
    const action = target === '辅路' ? '驶入辅路' : '汇入主路';
    // A short lateral connection between parallel carriageways represents
    // one change of road, not a pair of turns onto a crossing street.
    if (offset) {
      for (let i=turnPoints.length-1;i>=0;i--) {
        const turn=turnPoints[i];
        if (turn.distance >= distance-1 && turn.distance <= to.start+1 &&
            !turn.roadTransition && /^(左转|右转)$/.test(turn.direction)) turnPoints.splice(i,1);
      }
    }
    let nearby = !offset && turnPoints.reduce((closest, turn) => {
      if (turn.roadTransition || !/^(左转|右转|偏左转|偏右转|靠左|靠右)$/.test(turn.direction)
          || turn.distance < distance-45 || turn.distance > to.start+4
          || (turn.roadName && turn.roadName !== to.name && turn.distance < distance-3)) return closest;
      return !closest || Math.abs(turn.distance-distance)<Math.abs(closest.distance-distance) ? turn : closest;
    },undefined);
    if (nearby) {
      // A curved entrance can trigger both bearing windows. Coalesce only
      // continuous bends without a signal, fork or second street choice.
      const index = turnPoints.indexOf(nearby);
      const previous = turnPoints[index-1];
      if (previous && previous.direction === nearby.direction && !previous.roadTransition &&
          !previous.roadName && !nearby.roadName && distance-previous.distance <= 65 &&
          nearby.distance-previous.distance <= 45 && previous.distance >= from.start &&
          context.junctions && context.trafficSignals &&
          !context.junctions.some(j=>j.distance>=previous.distance-3 && j.distance<=distance+1) &&
          !context.trafficSignals.some(d=>d>=previous.distance-3 && d<=distance+1)) {
        const sign = nearby.direction === '左转' ? -1 : 1;
        const angles = [];
        for (let d=previous.distance; d<nearby.distance; d+=6)
          angles.push(segmentBearing(pointAt(d-3),pointAt(d+3)));
        if (angles.length>=3 && angles.every((a,i)=>i===0 ||
            (a!=null && angles[i-1]!=null && sign*((a-angles[i-1]+540)%360-180)>1))) {
          turnPoints.splice(index,1);
          nearby = previous;
        }
      }
      nearby.roadTransition = target;
      nearby.roadName = to.name || nearby.roadName;
    } else {
      turnPoints.push({distance,point:pointAt(distance),direction:action,roadName:to.name,roadTransition:target,
        ...(offset ? {transitionEnd:to.start} : {})});
    }
  }
  for (const [i,side] of sections.entries()) {
    if (side.kind !== 'side') continue;
    for (const step of [-1,1]) {
      const near=sections[i+step];
      if (!near || near.kind==='side') continue;
      let main=near, offset=false;
      if (!paired(side,main)) {
        const other=sections[i+2*step];
        const length=near.end-near.start;
        const connector=(!near.name || /匝道|连接线/.test(near.name)) && length<=90;
        if (paired(side,other) && (connector || length<=25)) {
          const before=step<0?other:side, after=step<0?side:other;
          const a=heading(before,true), b=heading(after,false);
          const aligned=a!=null && b!=null && Math.abs((b-a+540)%360-180)<=35;
          if (connector || aligned) {
            main=other;
            offset=aligned && length<=25;
          }
        }
      }
      if (paired(side,main)) {
        if (step<0) transition(main,side,'辅路',offset);
        else transition(side,main,'主路',offset);
      } else if (step<0 && side.name && side.end-side.start>=30 && (near.name ||
          (near.end-near.start<=25 && sections[i-2]?.name))) {
        // Entry onto a named frontage road from another street is explicit.
        // Its exit onto an unrelated street is not a merge onto the main road.
        transition(near.name ? near : sections[i-2],side,'辅路');
      }
    }
  }
  turnPoints.sort((a, b) => a.distance - b.distance);
  return { length, pointAt, viewBearingAt, turns: turnPoints };
}

const simulationSpeedMetersPerSecond = 50 / 3.6;

module.exports = { createPointReviewer, createRouteReplay, simulationSpeedMetersPerSecond };
