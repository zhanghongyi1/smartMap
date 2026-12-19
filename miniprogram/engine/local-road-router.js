const { createPointReviewer, roadLevel } = require('./route-planner');

const metersPerDegree = 111195;
const publicValues = new Set(['yes', 'designated', 'permissive', 'official']);
const driveable = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/;
const earthRadius = 6378245;
const eccentricity = 0.006693421622965943;
const longRouteMeters = 20000;

function toGcj02({ lat, lon }) {
  const x = lon - 105, y = lat - 35;
  const harmonic = (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  const dy = -100 + 2 * x + 3 * y + .2 * y * y + .1 * x * y + .2 * Math.sqrt(Math.abs(x))
    + harmonic + (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3
    + (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y / 30 * Math.PI)) * 2 / 3;
  const dx = 300 + x + 2 * y + .1 * x * x + .1 * x * y + .1 * Math.sqrt(Math.abs(x))
    + harmonic + (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3
    + (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
  const rad = lat * Math.PI / 180;
  const magic = 1 - eccentricity * Math.sin(rad) ** 2;
  return {
    latitude: lat + 180 * dy / ((earthRadius * (1 - eccentricity) / magic ** 1.5) * Math.PI),
    longitude: lon + 180 * dx / (earthRadius / Math.sqrt(magic) * Math.cos(rad) * Math.PI),
  };
}

function distance(a, b) {
  return metersPerDegree * Math.hypot(a.latitude - b.latitude,
    (a.longitude - b.longitude) * Math.cos((a.latitude + b.latitude) * Math.PI / 360));
}

function bearing(a, b) {
  return Math.atan2((b.longitude - a.longitude) * Math.cos(b.latitude * Math.PI / 180),
    b.latitude - a.latitude) * 180 / Math.PI;
}

function turnAngle(approach, departure) {
  return (departure - approach + 540) % 360 - 180;
}

function hasSignal(edge) {
  const tags = edge.to.tags;
  const direction = tags['traffic_signals:direction'];
  return tags.highway === 'traffic_signals' && (!direction || direction === (edge.forward ? 'forward' : 'backward'));
}

function project(point, edge) {
  const scale = Math.cos(point.latitude * Math.PI / 180);
  const x = (edge.to.longitude - edge.from.longitude) * scale, y = edge.to.latitude - edge.from.latitude;
  const px = (point.longitude - edge.from.longitude) * scale, py = point.latitude - edge.from.latitude;
  const fraction = Math.max(0, Math.min(1, (px * x + py * y) / (x * x + y * y)));
  const snapped = {
    latitude: edge.from.latitude + (edge.to.latitude - edge.from.latitude) * fraction,
    longitude: edge.from.longitude + (edge.to.longitude - edge.from.longitude) * fraction,
  };
  return { edge, snapped, gap: distance(point, snapped), fraction };
}

function permitted(tags) {
  const mode = tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  return (!mode || publicValues.has(mode))
    && !Object.keys(tags).some(key => /^(access|motorcar|motor_vehicle|vehicle|oneway)(:.*)?:conditional$/.test(key));
}

function turnRules(elements) {
  const rules = new Map(), unsupportedWays = new Set();
  for (const { type, tags = {}, members = [] } of elements) {
    if (type !== 'relation' || !tags.type?.startsWith('restriction')) continue;
    if ((tags.except ?? '').split(/[;,]/).some(mode => ['motorcar', 'motor_vehicle', 'vehicle'].includes(mode.trim()))) continue;
    const rule = tags['restriction:motorcar'] ?? tags['restriction:motor_vehicle'] ?? tags.restriction;
    const from = members.filter(member => member.role === 'from' && member.type === 'way');
    const to = members.filter(member => member.role === 'to' && member.type === 'way');
    const via = members.filter(member => member.role === 'via');
    if (!rule || via.length !== 1 || via[0].type !== 'node' || Object.keys(tags).some(key => key.endsWith(':conditional'))) {
      // Until a conditional or via-way restriction can be expanded, avoid its
      // via ways (or both endpoint ways if no via way is listed).
      for (const way of (via.some(member => member.type === 'way') ? via : [...from, ...to])) {
        if (way.type === 'way') unsupportedWays.add(way.ref);
      }
      continue;
    }
    for (const member of from) {
      const key = via[0].ref + ':' + member.ref;
      if (!rules.has(key)) rules.set(key, []);
      rules.get(key).push({ only: rule.startsWith('only_'), ways: new Set(to.map(way => way.ref)),
        uTurn: rule === 'no_u_turn' });
    }
  }
  return { rules, unsupportedWays };
}

// Stable minimum heap: equal-cost entries keep the original search's
// most-recent-first order, so replacing the queue does not change route ties.
class RouteQueue {
  constructor() { this.entries = []; this.sequence = 0; }
  get length() { return this.entries.length; }
  before(a, b) {
    return a.seconds < b.seconds || (a.seconds === b.seconds && a.sequence > b.sequence);
  }
  push(edge, seconds) {
    const entry = { edge, seconds, sequence: this.sequence++ };
    const entries = this.entries;
    let index = entries.length;
    entries.push(entry);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.before(entry, entries[parent])) break;
      entries[index] = entries[parent];
      index = parent;
    }
    entries[index] = entry;
  }
  pop() {
    const entries = this.entries, first = entries[0], last = entries.pop();
    if (entries.length) {
      let index = 0;
      while (index * 2 + 1 < entries.length) {
        let child = index * 2 + 1;
        if (child + 1 < entries.length && this.before(entries[child + 1], entries[child])) child++;
        if (!this.before(entries[child], last)) break;
        entries[index] = entries[child];
        index = child;
      }
      entries[index] = last;
    }
    return first;
  }
}

function segmentKey(edge) {
  return `${edge.way}:${Math.min(edge.physicalFrom, edge.physicalTo)}:${Math.max(edge.physicalFrom, edge.physicalTo)}`;
}

function routeOnLocalRoads(elements, cameras, origin, destination, options = {}) {
  const graph = prepareRoadGraph(elements, cameras, options.convert ?? toGcj02, options.allowRuralRoads);
  // Penalties change costs but never connectivity. Once the narrow snaps fail,
  // all alternatives on this graph need the same wider endpoint set.
  let widened = false;
  const solve = searchOptions => {
    if (widened) return searchRoads(elements, cameras, origin, destination, searchOptions, true, graph);
    const result = searchRoads(elements, cameras, origin, destination, searchOptions, false, graph);
    if (result.reason !== 'NO_CLEAR_CONNECTED_ROUTE' || (options.snapLimitMeters ?? 85) <= 30) return result;
    widened = true;
    return searchRoads(elements, cameras, origin, destination, searchOptions, true, graph);
  };
  const first = solve({ ...options, collectSegments: true });
  if (!first.route || first.blockers.length) {
    const { _segments, ...route } = first;
    return route;
  }
  const score = route => route.durationSeconds + 4 * (route.originGapMeters + route.destinationGapMeters);
  const motorwayMeters = route => route._segments.reduce((sum, segment) =>
    sum + (/^motorway(_link)?$/.test(segment.highway) ? segment.meters : 0), 0);
  let preferred = first, preferredFactor = 1;
  if (first.distanceMeters >= longRouteMeters) {
    for (const motorwayFactor of [.7, .85]) {
      const candidate = solve({ ...options, collectSegments: true, motorwayFactor });
      if (candidate.route && !candidate.blockers.length
          && candidate.durationSeconds <= first.durationSeconds * 1.3
          && candidate.distanceMeters <= first.distanceMeters * 1.3
          && score(candidate) <= score(first) * 1.3) {
        if (motorwayMeters(candidate) > motorwayMeters(first) + 1) {
          preferred = candidate;
          preferredFactor = motorwayFactor;
        }
        break;
      }
    }
  }
  if ((options.alternativeCount ?? 1) < 2) {
    const { _segments, ...route } = preferred;
    return route;
  }
  const penalties = new Map(), candidates = [preferred];
  const overlap = (a, b) => {
    const segments = new Map(a._segments.map(s => [s.key, s.meters]));
    const shared = b._segments.reduce((sum, s) => sum + Math.min(s.meters, segments.get(s.key) ?? 0), 0);
    return shared / Math.max(1, Math.min(a.distanceMeters, b.distanceMeters));
  };
  if (preferred !== first && overlap(preferred, first) < .9) candidates.push(first);
  let current = preferred;
  for (let attempt = 1; attempt <= 4; attempt++) {
    for (const { key } of current._segments) penalties.set(key, (penalties.get(key) ?? 0) + .8);
    const next = solve({ ...options, collectSegments: true, penalties,
      motorwayFactor: preferredFactor });
    if (!next.route || next.blockers.length) break;
    current = next;
    if (next.durationSeconds > first.durationSeconds * 1.8 + 180 || next.distanceMeters > first.distanceMeters * 1.6 + 1500) continue;
    if (candidates.every(candidate => overlap(candidate, next) < .9)) candidates.push(next);
  }
  const others = candidates.slice(1).sort((a, b) => score(a) - score(b) || a.distanceMeters - b.distanceMeters);
  if (preferred !== first) candidates.splice(1, candidates.length - 1, ...others);
  else candidates.sort((a, b) => score(a) - score(b) || a.distanceMeters - b.distanceMeters);
  const alternatives = candidates.slice(0, 2).map(({ _segments, ...route }) => route);
  return { ...alternatives[0], alternatives };
}

const laneDirections = new Map([
  ['left', '左转'], ['slight_left', '偏左转'], ['sharp_left', '左后转'],
  ['through', '直行'], ['right', '右转'], ['slight_right', '偏右转'],
  ['sharp_right', '右后转'], ['reverse', '掉头'],
  ['merge_to_left', '向左并道'], ['merge_to_right', '向右并道'],
  ['slide_left', '向左移'], ['slide_right', '向右移'], ['next_right', '下个路口右转'],
]);

function directionLaneData(tags, forward, oneWay) {
  const suffix = forward ? 'forward' : 'backward';
  const countTag = tags[`lanes:${suffix}`] ?? (oneWay ? tags.lanes : undefined);
  const count = Number(countTag);
  const laneCount = Number.isInteger(count) && count > 0 ? count : undefined;
  const raw = tags[`turn:lanes:${suffix}`] ?? (oneWay ? tags['turn:lanes'] : undefined);
  if (typeof raw !== 'string' || !raw) return { laneCount };
  const marked = raw.split('|');
  if (marked.length > 10 || (laneCount && marked.length !== laneCount)) return { laneCount };
  const directions = marked.map(lane => [...new Set(
    lane.split(';').map(tag => tag.trim()).filter(tag => tag && tag !== 'none')
      .map(tag => laneDirections.get(tag) ?? '方向未知'),
  )]);
  return { laneCount: laneCount ?? marked.length, directions };
}

function markedMovement(branch, directions) {
  if (!branch || !directions) return branch?.direction;
  const angle = Math.abs(branch.angle);
  const side = branch.angle < 0 ? '左' : '右';
  const precise = angle > 125 && angle < 150 ? `${side}后转`
    : angle >= 15 && angle <= 45 ? `偏${side}转` : undefined;
  return precise && directions.some(lane => lane.includes(precise)) ? precise : branch.direction;
}

const highwayRamp = /^(motorway|trunk)_link$/;

const localConnector = /^(primary|secondary|tertiary)_link$/;

function rightTurnConnector(path, index, approach, points) {
  const incoming = path[index];
  const first = path[index + 1];
  if (incoming.highway.endsWith('_link') || !localConnector.test(first.highway) || !first.oneWay) return false;
  let exit = index + 2;
  let length = first.meters;
  while (exit < path.length && localConnector.test(path[exit].highway) && path[exit].oneWay) {
    length += path[exit].meters;
    exit++;
  }
  const receiving = path[exit];
  if (!receiving || length > 180 || receiving.highway.endsWith('_link')) return false;
  const entryAngle = turnAngle(approach, bearing(incoming.to, points.get(first.physicalTo)));
  const exitAngle = turnAngle(approach, bearing(receiving.from, points.get(receiving.physicalTo)));
  return entryAngle >= -10 && entryAngle <= 100 && exitAngle >= 45 && exitAngle <= 135;
}

function connectionGuidance(incoming, next, exits) {
  const incomingRamp = highwayRamp.test(incoming.highway);
  const outgoingRamp = highwayRamp.test(next.highway);
  if (!incomingRamp && outgoingRamp) {
    return { direction: '驶入匝道', roadName: '' };
  }
  if (incomingRamp && !outgoingRamp) {
    if (next.kind === 'side') return { direction: '汇入辅路', roadName: next.name };
    if (next.kind === 'main' || next.highway === 'trunk') {
      return { direction: '汇入主路', roadName: next.name };
    }
  }
  if (incoming.kind === 'side' && next.kind === 'side'
      && [...exits.values()].some(edge => edge.physicalTo !== next.physicalTo && highwayRamp.test(edge.highway))) {
    return { direction: '保持在辅路', roadName: next.name || incoming.name };
  }
}

function ruralRoad(tags, name) {
  // Unclassified roads also occur in cities. Only use explicit rural markers.
  return /(?:^|;)\s*[YC]\s*\d{3,4}\s*(?:;|$)/i.test(tags.ref || '') || /^(乡道|村道)|[乡村]道$/.test(name);
}

function unsuitableRuralRoad(tags) {
  const tooNarrow = value => {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(?:m|米)?\s*$/i.exec(value);
    return match && Number(match[1]) < 2.5;
  };
  return tooNarrow(tags.width) || tooNarrow(tags.maxwidth) || tooNarrow(tags['maxwidth:physical'])
    || /^(mud|sand|earth|dirt|ground|unpaved|gravel|grass)$/.test(tags.surface)
    || /^(bad|very_bad|horrible|very_horrible|impassable)$/.test(tags.smoothness);
}

function prepareRoadGraph(elements, cameras, convert, allowRuralRoads = true) {
  const ruralWays = new Set();
  const points = new Map(), edges = new Map(), roadNodes = new Set();
  const contextRoads = [];
  const { rules, unsupportedWays } = turnRules(elements);
  for (const node of elements) {
    if (node.type === 'node') points.set(node.id, { id: node.id, ...convert(node), tags: node.tags ?? {} });
  }
  function addEdge(from, to, way, name, kind, highway, speed, forward, laneCount, laneDirections, oneWay, level) {
    if (!from || !to) return;
    const meters = distance(from, to);
    if (meters < .05) return;
    const edge = { from, to, way, name, kind, highway, rural:ruralWays.has(way), meters, forward, oneWay, level,
      seconds: meters / speed * 3.6, physicalFrom: from.id, physicalTo: to.id, laneCount, laneDirections };
    if (!edges.has(from.id)) edges.set(from.id, []);
    edges.get(from.id).push(edge);
    roadNodes.add(from);
    roadNodes.add(to);
  }
  for (const { type, id, tags = {}, nodes = [] } of elements) {
    if (type !== 'way' || !driveable.test(tags.highway)) continue;
    const name = tags['name:zh'] ?? tags.name ?? '';
    const kind = /辅路/.test(name) ? 'side' : /主路/.test(name) || tags.highway === 'motorway' ? 'main' : 'unknown';
    const level = roadLevel(tags);
    if (cameras.length) {
      for (let i = 1; i < nodes.length; i++) {
        const from = points.get(nodes[i - 1]), to = points.get(nodes[i]);
        if (from && to) contextRoads.push({
          from: {latitude: from.latitude, longitude: from.longitude},
          to: {latitude: to.latitude, longitude: to.longitude}, name, kind, level,
        });
      }
    }
    if (unsupportedWays.has(id) || !permitted(tags)) continue;
    if (ruralRoad(tags, name)) {
      if (!allowRuralRoads || unsuitableRuralRoad(tags)) continue;
      ruralWays.add(id);
    }
    if (['driveway', 'parking_aisle', 'drive-through', 'emergency_access'].includes(tags.service)) continue;
    const oneWay = tags['oneway:motorcar'] ?? tags['oneway:motor_vehicle'] ?? tags.oneway
      ?? (tags.junction === 'roundabout' || tags.highway === 'motorway' ? 'yes' : 'no');
    if (!['yes', '1', 'true', '-1', 'no', '0', 'false'].includes(oneWay)) continue;
    const speed = Number(tags.maxspeed) || (/motorway|trunk/.test(tags.highway) ? 65 : /primary|secondary/.test(tags.highway) ? 40 : 25);
    const isOneWay = !['no', '0', 'false'].includes(oneWay);
    const forward = directionLaneData(tags, true, isOneWay);
    const backward = directionLaneData(tags, false, isOneWay);
    for (let i = 1; i < nodes.length; i++) {
      const from = points.get(nodes[i - 1]), to = points.get(nodes[i]);
      if (oneWay !== '-1') {
        addEdge(from, to, id, name, kind, tags.highway, speed, true, forward.laneCount,
          i === nodes.length - 1 ? forward.directions : undefined, isOneWay, level);
      }
      if (!isOneWay || oneWay === '-1') {
        addEdge(to, from, id, name, kind, tags.highway, speed, false, backward.laneCount,
          i === 1 ? backward.directions : undefined, isOneWay, level);
      }
    }
  }
  const physicalEdges = [...edges.values()].flat();
  const bounds = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
  for (const node of roadNodes) {
    bounds.west = Math.min(bounds.west, node.longitude);
    bounds.east = Math.max(bounds.east, node.longitude);
    bounds.south = Math.min(bounds.south, node.latitude);
    bounds.north = Math.max(bounds.north, node.latitude);
  }
  const review = createPointReviewer(cameras, contextRoads);
  return { points, edges, roadNodes, review, rules, physicalEdges, bounds, snaps:new Map() };
}

function searchRoads(elements, cameras, origin, destination, {
  convert = toGcj02, snapLimitMeters = 85, onProgress = () => {}, originHeading,
  penalties = new Map(), collectSegments = false, motorwayFactor = 1,
}, widenEndpoints = false, graph = prepareRoadGraph(elements, cameras, convert)) {
  const { points, roadNodes, review, rules, physicalEdges, bounds } = graph;
  // Only destination connector lists differ between searches.
  const connectors = new Map();
  const outgoing = id => connectors.get(id) ?? graph.edges.get(id) ?? [];
  // A little padding lets places immediately beside a coverage edge snap to it.
  const outside = point => point.longitude < bounds.west - .002 || point.longitude > bounds.east + .002
    || point.latitude < bounds.south - .002 || point.latitude > bounds.north + .002;
  if (roadNodes.size && (outside(origin) || outside(destination))) {
    return { reason: 'OUTSIDE_LOCAL_COVERAGE', roadNodes: roadNodes.size };
  }
  onProgress({ stage: 'graph', nodes: roadNodes.size, directedEdges: physicalEdges.length });

  const nearest = place => {
    if (!graph.snaps.has(place)) {
      let gap = Infinity;
      const nearby = [];
      for (const edge of physicalEdges) {
        const candidate = project(place, edge);
        gap = Math.min(gap, candidate.gap);
        if (candidate.gap <= snapLimitMeters) nearby.push(candidate);
      }
      nearby.sort((a,b) => a.gap - b.gap);
      graph.snaps.set(place, {gap, candidates:nearby.slice(0,64)});
    }
    const snap = graph.snaps.get(place);
    return widenEndpoints ? snap : {gap:snap.gap,
      candidates:snap.candidates.slice(0,12).filter(item => item.gap <= snap.gap + 30)};
  };
  const startSnap = nearest(origin), endSnap = nearest(destination);
  onProgress({ stage: 'snap', originGap: startSnap.gap, destinationGap: endSnap.gap });

  if (!startSnap.candidates.length || !endSnap.candidates.length) {
    return { reason: 'ENDPOINT_NOT_ON_ROAD', roadNodes: roadNodes.size,
      originGapMeters: startSnap.gap, destinationGapMeters: endSnap.gap,
      originNeedsRoad: !startSnap.candidates.length, destinationNeedsRoad: !endSnap.candidates.length };
  }

  const finishes = new Map();
  const shortEdge = (edge, from, to, proportion) => ({
    ...edge, from, to, meters: edge.meters * proportion, seconds: edge.seconds * proportion, allowed: undefined,
  });
  for (const [index, item] of endSnap.candidates.entries()) {
    const { edge, snapped, gap, fraction } = item;
    if (fraction <= 0.0001 || fraction >= 0.9999) {
      const node = fraction <= 0.0001 ? edge.from : edge.to;
      finishes.set(node.id, Math.min(gap, finishes.get(node.id) ?? Infinity));
      continue;
    }
    const node = { ...snapped, id: 'end-' + index, tags: {} };
    const arrival = shortEdge(edge, edge.from, node, fraction);
    if (!connectors.has(edge.from.id)) connectors.set(edge.from.id, [...outgoing(edge.from.id)]);
    connectors.get(edge.from.id).push(arrival);
    finishes.set(node.id, gap);
  }
  const pending = new RouteQueue(), cost = new Map(), parent = new Map();
  let visited = 0, excluded = 0;
  const reportSearch = () => onProgress({ stage: 'search', visited, excluded });
  function enqueue(edge, seconds, previous) {
    if (seconds >= (cost.get(edge) ?? Infinity)) return;
    if (edge.allowed === undefined) {
      edge.allowed = !review.hasBlocker({ coordinates: [edge.from, edge.to],
        roadNames: ['', edge.name], roadLevels: [null, edge.level], roadClasses: ['unknown', edge.kind] });
      if (!edge.allowed) excluded++;
    }
    if (!edge.allowed) return;
    cost.set(edge, seconds);
    if (previous) parent.set(edge, previous);
    pending.push(edge, seconds);
  }
  const gapCost = 4;
  const travelCost = edge => edge.seconds * (1 + (penalties.get(segmentKey(edge)) ?? 0))
    * (/^motorway(_link)?$/.test(edge.highway) ? motorwayFactor : 1);
  const startCost = (edge, gap) => {
    if (!Number.isFinite(originHeading)) return travelCost(edge) + gap * gapCost;
    const east = (edge.to.longitude - edge.from.longitude) * Math.cos(edge.from.latitude * Math.PI / 180);
    const north = edge.to.latitude - edge.from.latitude;
    const bearing = Math.atan2(east, north) * 180 / Math.PI;
    const difference = Math.abs((bearing - originHeading + 540) % 360 - 180);
    // Prefer the carriageway the device is moving along, with a tolerance for bends.
    return travelCost(edge) + gap * gapCost + Math.max(0, difference - 35) * 1.5;
  };
  for (const [index, { edge, snapped, gap, fraction }] of startSnap.candidates.entries()) {
    if (fraction <= 0.0001 || fraction >= 0.9999) {
      const node = fraction <= 0.0001 ? edge.from : edge.to;
      for (const next of outgoing(node.id)) enqueue(next, startCost(next, gap));
      continue;
    }
    const node = { ...snapped, id: 'start-' + index, tags: {} };
    const departure = shortEdge(edge, node, edge.to, 1 - fraction);
    enqueue(departure, startCost(departure, gap));
    for (const target of endSnap.candidates) {
      if (target.edge !== edge || target.fraction <= fraction || target.fraction >= 0.9999) continue;
      const directEnd = { ...target.snapped, id: 'direct-' + index + '-' + target.fraction, tags: {} };
      finishes.set(directEnd.id, target.gap);
      const direct = shortEdge(edge, node, directEnd, target.fraction - fraction);
      enqueue(direct, startCost(direct, gap));
    }
  }
  function exitsAfter(edge) {
    const tags = edge.to.tags;
    if (!permitted(tags) || (tags.barrier && !publicValues.has(tags.motor_vehicle ?? tags.access)
      && !['cattle_grid', 'toll_booth', 'border_control', 'entrance'].includes(tags.barrier))) return [];
    const restrictions = rules.get(edge.to.id + ':' + edge.way) ?? [];
    return outgoing(edge.to.id).filter(next => next.physicalTo !== edge.physicalFrom
      && !restrictions.some(rule => rule.only ? !rule.ways.has(next.way) : !rule.uTurn && rule.ways.has(next.way)));
  }
  function turnDelay(incoming, next) {
    const wayChange = incoming.way === next.way ? 0 : 2;
    if (!hasSignal(incoming)) return wayChange;
    const approach = bearing(points.get(incoming.physicalFrom), incoming.to);
    const angle = turnAngle(approach, bearing(incoming.to, points.get(next.physicalTo)));
    // Estimate a modest delay for an at-grade right turn at a mapped signal.
    return wayChange + (angle >= 35 && angle <= 135 ? 12 : 0);
  }

  let selected, selectedCost = Infinity;
  while (pending.length) {
    const { edge, seconds } = pending.pop();
    if (seconds !== cost.get(edge)) continue;
    if (seconds >= selectedCost) break;
    if (++visited % 500 === 0) reportSearch();
    if (finishes.has(edge.to.id) && seconds + finishes.get(edge.to.id) * gapCost < selectedCost) {
      selected = edge;
      selectedCost = seconds + finishes.get(edge.to.id) * gapCost;
    }
    for (const next of exitsAfter(edge)) {
      enqueue(next, seconds + travelCost(next) + turnDelay(edge, next), edge);
    }
  }
  reportSearch();
  if (!selected) return { reason: 'NO_CLEAR_CONNECTED_ROUTE', roadNodes: roadNodes.size };
  const path = [];
  for (let edge = selected; edge; edge = parent.get(edge)) path.push(edge);
  path.reverse();
  const coordinates = [path[0].from, ...path.map(edge => edge.to)];
  const junctions = [], trafficSignals = [];
  let meters = 0;
  for (let index = 0; index < path.length - 1; index++) {
    const incoming = path[index], next = path[index + 1], node = incoming.to;
    meters += metersPerDegree * Math.hypot(node.latitude - incoming.from.latitude,
      (node.longitude - incoming.from.longitude) * Math.cos(node.latitude * Math.PI / 180));
    if (hasSignal(incoming)) trafficSignals.push(meters);
    const exits = new Map(exitsAfter(incoming).map(edge => [edge.physicalTo, edge]));
    const approach = bearing(points.get(incoming.physicalFrom), node);
    const dedicatedRight = rightTurnConnector(path, index, approach, points);
    let connection = dedicatedRight ? { direction: '走右转专用道', roadName: '' }
      : connectionGuidance(incoming, next, exits);
    if (exits.size < 2 && !connection && !incoming.laneDirections) continue;
    const branches = [...exits].map(([id, edge]) => {
      const angle = turnAngle(approach, bearing(node, points.get(id)));
      const direction = Math.abs(angle) <= 30 ? '直行'
        : Math.abs(angle) >= 150 ? '掉头' : angle < 0 ? '左转' : '右转';
      return { angle, direction, highway: edge.highway, selected: id === next.physicalTo };
    }).sort((a, b) => a.angle - b.angle);
    const selected = branches.find(branch => branch.selected);
    const movement = dedicatedRight ? '右转' : markedMovement(selected, incoming.laneDirections);
    const recommend = movement && (dedicatedRight ||
      !branches.some(branch => !branch.selected && markedMovement(branch, incoming.laneDirections) === movement));
    const lanes = incoming.laneDirections?.map(directions => ({
      directions, selected: Boolean(recommend && directions.includes(movement)),
    }));
    if (!connection && movement === '右转' && lanes?.some(lane => lane.selected && lane.directions.length === 1)) {
      connection = { direction: '走右转专用道', roadName: next.name };
    }
    if (exits.size < 2 && !connection && !lanes?.some(lane => lane.directions.length || lane.selected)) continue;
    // Forward branches on through roads form a fork; residential entrances and
    // ordinary perpendicular cross streets do not.
    const throughRoad = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$/;
    const forward = branches.filter(branch => Math.abs(branch.angle) <= 48 && throughRoad.test(branch.highway));
    const others = forward.filter(branch => !branch.selected && Math.abs(branch.angle - selected?.angle) >= 18);
    let fork;
    if (throughRoad.test(incoming.highway) && forward.includes(selected) && others.length) {
      if (Math.abs(selected.angle) <= 12) fork = '分岔直行';
      else if (others.every(branch => selected.angle < branch.angle)) fork = '走左侧分岔';
      else if (others.every(branch => selected.angle > branch.angle)) fork = '走右侧分岔';
    }
    const otherNames = new Set([...exits.values()].map(edge => edge.name).filter(name => name && name !== incoming.name));
    const crossRoad = next.name !== incoming.name && next.name ? next.name
      : otherNames.size === 1 ? otherNames.values().next().value : undefined;
    const name = incoming.name && crossRoad ? `${incoming.name}与${crossRoad}交叉口` : undefined;
    const hasForwardBranch = branches.some(branch => !branch.selected && Math.abs(branch.angle) <= 48);
    let forkSide;
    if (selected && Math.abs(selected.angle) <= 48 && hasForwardBranch) {
      const choices = branches.filter(branch => !branch.selected && Math.abs(branch.angle) <= 48);
      if (choices.every(branch => Math.abs(branch.angle - selected.angle) >= 8)) {
        if (choices.every(branch => branch.angle > selected.angle)) forkSide = 'left';
        else if (choices.every(branch => branch.angle < selected.angle)) forkSide = 'right';
        else if (choices.length === 2) forkSide = 'middle';
      }
    }
    junctions.push({ distance: meters, hasForwardBranch, forkSide, branches: branches.map(({ direction, selected, highway }) => ({
      direction: connection && !selected && highwayRamp.test(highway) ? '匝道' : direction, selected,
    })), lanes, laneCount: incoming.laneCount, fork, name, connection });
  }
  const route = { coordinates: coordinates.map(({ latitude, longitude }) => ({ latitude, longitude })),
    roadLevels: [null, ...path.map(edge => edge.level)],
    roadNames: ['', ...path.map(edge => edge.name)], roadLaneCounts: [undefined, ...path.map(edge => edge.laneCount)], roadClasses: ['unknown', ...path.map(edge => edge.kind)] };
  route.roadContext = review.context(route);
  const blockers = review(route);
  onProgress({ stage: 'review', blockers: blockers.length });
  const segmentSeconds = path.map((edge, index) =>
    edge.seconds + (index > 0 ? turnDelay(path[index - 1], edge) : 0));
  return { route, blockers, points: review.inspect(route), junctions, trafficSignals,
    ruralMeters: path.reduce((sum, edge) => sum + (edge.rural ? edge.meters : 0), 0),
    distanceMeters: path.reduce((sum, edge) => sum + edge.meters, 0),
    durationSeconds: segmentSeconds.reduce((sum, seconds) => sum + seconds, 0), segmentSeconds,
    originGapMeters: distance(origin, coordinates[0]), destinationGapMeters: distance(destination, coordinates[coordinates.length - 1]),
    roadNodes: roadNodes.size,
    ...(collectSegments ? { _segments: path.map(edge => ({ key: segmentKey(edge), meters: edge.meters, highway: edge.highway })) } : {}) };
}


function roadTileKeys(manifest, origin, destination, padding, latitudePadding = padding) {
  const toTile = coordinate => Math.floor(coordinate / manifest.tileSize);
  const west = toTile(Math.min(origin.longitude, destination.longitude) - padding);
  const east = toTile(Math.max(origin.longitude, destination.longitude) + padding);
  const south = toTile(Math.min(origin.latitude, destination.latitude) - latitudePadding);
  const north = toTile(Math.max(origin.latitude, destination.latitude) + latitudePadding);
  return manifest.tiles.filter(key => {
    const [x, y] = key.split('-').map(Number);
    return x >= west && x <= east && y >= south && y <= north;
  });
}

async function routeFromTileFiles(cameras, origin, destination, { onProgress = () => {}, fetchTile, originHeading, allowRuralRoads, alternativeCount = 1 } = {}) {
  const manifestResponse = await fetchTile('./local-road-tiles/manifest.json');
  if (!manifestResponse.ok) throw Error('本地路网索引未加载。');
  const manifest = await manifestResponse.json();
  const signalNodes = new Map(manifest.trafficSignals?.nodes ?? []);
  const [west, south, east, north] = manifest.bounds;
  const outside = point => point.longitude < west - .02 || point.longitude > east + .02
    || point.latitude < south - .02 || point.latitude > north + .02;
  if (outside(origin) || outside(destination)) return { reason: 'OUTSIDE_LOCAL_COVERAGE' };

  const loaded = new Set(), records = new Map();
  let result = { reason: 'OUTSIDE_LOCAL_COVERAGE' };
  // Coordinates passed from the map are GCJ-02; cells are WGS84. Padding
  // covers the offset and leaves room for an alternate route.
  const longitudeSpan = Math.abs(origin.longitude - destination.longitude);
  const latitudeSpan = Math.abs(origin.latitude - destination.latitude);
  const span = Math.max(longitudeSpan, latitudeSpan);
  const longPadding = Math.max(.075, Math.min(.2, span * .35));
  const paddings = distance(origin, destination) >= longRouteMeters
    ? [[.075 + (longPadding - .075) * latitudeSpan / span, .075 + (longPadding - .075) * longitudeSpan / span]]
    : [[.025, .025], [.075, .075]];
  for (const [longitudePadding, latitudePadding] of paddings) {
    const keys = roadTileKeys(manifest, origin, destination, longitudePadding, latitudePadding).filter(key => !loaded.has(key));
    if (!keys.length) continue;
    for (let start = 0; start < keys.length; start += 6) {
      await Promise.all(keys.slice(start, start + 6).map(async key => {
        const response = await fetchTile(`./local-road-tiles/${key}.json`);
        if (!response.ok) throw Error('有一块本地路网未加载，请刷新后重试。');
        const { elements } = await response.json();
        for (const element of elements) {
          if (element.type === 'node' && signalNodes.has(element.id)) {
            const direction = signalNodes.get(element.id);
            element.tags = { ...element.tags, highway: 'traffic_signals' };
            if (direction) element.tags['traffic_signals:direction'] = direction;
          }
          records.set(element.type + ':' + element.id, element);
        }
        loaded.add(key);
      }));
    }
    onProgress({ stage: 'loaded', records: records.size, cameras: cameras.length, tiles: loaded.size });
    const candidate = routeOnLocalRoads([...records.values()], cameras, origin, destination, { snapLimitMeters: 240, onProgress, originHeading, allowRuralRoads, alternativeCount });
    if (!result.route || (candidate.route && !candidate.blockers.length)) result = candidate;
    if (result.route && !result.blockers.length && result.distanceMeters < longRouteMeters
        && (result.alternatives?.length ?? 1) >= alternativeCount) break;
  }
  return result;
}

module.exports = { toGcj02, routeOnLocalRoads, roadTileKeys, routeFromTileFiles };
