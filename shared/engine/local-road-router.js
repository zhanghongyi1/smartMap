const { createPointReviewer } = require('./route-planner');
const { roadKind, canLinkFrontage, matchesFrontageName, forEachRestrictedFrontage } = require('./frontage');

const metersPerDegree = 111195;
const publicValues = new Set(['yes', 'designated', 'permissive', 'official']);
const driveable = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/;
const earthRadius = 6378245;
const eccentricity = 0.006693421622965943;
const longRouteMeters = 20000;
const maxRouteChoices = 4;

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

// Queue priority includes the heuristic. Retain the actual cost separately
// for stale-entry checks and expansion, including when priority is negative.
class RouteQueue {
  constructor() { this.entries = []; this.sequence = 0; }
  get min() { return this.entries[0]?.seconds ?? Infinity; }
  before(a, b) {
    return a.seconds < b.seconds || (a.seconds === b.seconds && a.sequence > b.sequence);
  }
  push(edge, seconds, cost) {
    const entry = { edge, seconds, cost, sequence: this.sequence++ };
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

// Copy nested samples before tile I/O, progress callbacks or retries. Numeric
// weights are explicit static costs, used by offline callers without a clock.
function snapshotWeights(weights) {
  if (!weights) return;
  const samples = new Map();
  for (const [key, value] of Object.entries(weights)) {
    const fixed = Number.isFinite(value);
    const factor = fixed ? value : value?.factor;
    const remainingMs = fixed ? Infinity : value?.remainingMs;
    if (!Number.isFinite(factor) || factor <= 1 ||
        (!fixed && (!Number.isFinite(remainingMs) || remainingMs <= 0))) continue;
    samples.set(key, {extra: Math.min(3, factor) - 1, remaining: remainingMs / 1000});
  }
  if (samples.size) return samples;
}

function slowdown(sample, entry) {
  return sample ? sample.extra * Math.max(0, 1 - entry / sample.remaining) : 0;
}

function routeOnLocalRoads(elements, cameras, origin, destination, options = {}) {
  const graph = prepareRoadGraph(elements, cameras, options.convert ?? toGcj02);
  return routeOnGraph(graph,origin,destination,{...options,weights:snapshotWeights(options.edgeWeights)});
}

// Grade informs the free-flow speed and only breaks ties after ETA and delay.
function compareRoutes(a, b) {
  return a.durationSeconds - b.durationSeconds || a.congestionSeconds - b.congestionSeconds
    || b._arterialShare - a._arterialShare
    || a.originGapMeters + a.destinationGapMeters - (b.originGapMeters + b.destinationGapMeters)
    || a.distanceMeters - b.distanceMeters;
}

function publicRoute({ _segments, _arterialShare, ...result }) {
  return result;
}

// Compare with every faster selection, not only with the winner. A partial
// edge contributes only the length each route actually uses in common.
function distinctChoices(candidates, limit) {
  const selected = [];
  for (const route of [...candidates].sort(compareRoutes)) {
    const lengths = new Map();
    for (const {key,meters} of route._segments) lengths.set(key,(lengths.get(key) ?? 0)+meters);
    const duplicate = selected.some(previous => {
      let common = 0;
      for (const [key,meters] of lengths) common += Math.min(meters,previous.lengths.get(key) ?? 0);
      return common >= .9 * Math.min(previous.route.distanceMeters,route.distanceMeters);
    });
    if (!duplicate) selected.push({route,lengths});
    if (selected.length === limit) break;
  }
  return selected.map(item => publicRoute(item.route));
}

function routeOnGraph(graph, origin, destination, options) {
  // Every query has its own endpoint projections, including live heading.
  graph.snaps.clear();
  // Both searches use a common metric bounded by every edge cost, even
  // for partial edges. Use the smallest longitude scale in these tiles.
  const scale = Math.cos(Math.max(Math.abs(graph.bounds.south), Math.abs(graph.bounds.north)) * Math.PI / 180);
  const lower = (a,b) => Math.hypot(a.latitude-b.latitude, (a.longitude-b.longitude)*scale)
    * metersPerDegree * graph.minSecondsPerMeter * .999999;
  const potentials = new Map();
  function potential(node) {
    if (!potentials.has(node)) potentials.set(node,(lower(node,destination)-lower(origin,node))/2);
    return potentials.get(node);
  }
  // Penalties change costs but never connectivity. Once the narrow snaps fail,
  // all alternatives on this graph need the same wider endpoint set.
  // Never change edge costs while the two queues are exploring. The first
  // pass uses free flow for expiring samples. Each candidate is timed in
  // driving order, then its entry times refine the next fixed-cost pass.
  const arrivals = options.weights && [...options.weights.values()].some(w => Number.isFinite(w.remaining))
    ? new Map() : undefined;
  let widened = false;
  const solve = (overrides = {}) => {
    const searchOptions = { ...options, ...overrides, potential, arrivals };
    if (widened) return searchRoads(origin, destination, searchOptions, true, graph);
    const result = searchRoads(origin, destination, searchOptions, false, graph);
    if (result.reason !== 'NO_CLEAR_CONNECTED_ROUTE' || (options.snapLimitMeters ?? 85) <= 30) return result;
    widened = true;
    return searchRoads(origin, destination, searchOptions, true, graph);
  };
  const first = solve();
  if (!first.route || first.blockers.length) return publicRoute(first);
  const candidates = [first];
  const remember = result => {
    if (!arrivals) return false;
    let changed = false;
    for (const segment of result._segments) {
      if (!segment.sampleKey) continue;
      const previous = arrivals.get(segment.sampleKey);
      arrivals.set(segment.sampleKey, segment.entry);
      if (previous === undefined || Math.abs(previous - segment.entry) > .1) changed = true;
    }
    return changed;
  };
  // Bound re-search on a phone. A newly discovered detour can itself
  // encounter a sample, so give it a second chance before diversifying.
  let current = first;
  for (let pass = 0; pass < 2 && remember(current) && current.congestionSeconds > 0; pass++) {
    const next = solve();
    if (!next.route || next.blockers.length) break;
    candidates.push(next);
    current = next;
  }
  remember(current);
  candidates.sort(compareRoutes);
  const best = candidates[0];
  const limit = Math.min(maxRouteChoices,Math.floor(options.alternativeCount || 1));
  if (!(limit >= 2)) return publicRoute(best);

  // Motorway discounts and overlap penalties only generate new choices.
  // Neither affects final ranking, actual segment times or legal access.
  if (best.distanceMeters >= longRouteMeters) {
    for (const motorwayFactor of [.7, .85]) {
      const candidate = solve({motorwayFactor});
      if (candidate.route && !candidate.blockers.length
          && candidate.durationSeconds <= best.durationSeconds * 1.3
          && candidate.distanceMeters <= best.distanceMeters * 1.3) {
        candidates.push(candidate);
        remember(candidate);
        break;
      }
    }
  }
  const penalties = new Map();
  current = best;
  // Keep the first four exploration passes stable. Only spend more time
  // looking for a third or fourth choice when earlier passes overlapped.
  for (let attempt = 0; attempt < (limit > 2 ? 7 : 4); attempt++) {
    if (attempt >= 4 && distinctChoices(candidates,limit).length === limit) break;
    for (const {key} of current._segments) penalties.set(key, (penalties.get(key) ?? 0) + .8);
    const next = solve({penalties});
    if (!next.route || next.blockers.length) break;
    current = next;
    remember(next);
    if (next.durationSeconds <= best.durationSeconds ||
        (next.durationSeconds <= best.durationSeconds * 1.8 + 180 &&
         next.distanceMeters <= best.distanceMeters * 1.6 + 1500)) candidates.push(next);
  }
  const alternatives = distinctChoices(candidates,limit);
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

// Keep the geometry for map display and turn rules. A section spans only
// consecutive directed edges with no decision or merge between them.
function buildSections(graph) {
  const {edges, physicalEdges, rules} = graph;
  const restricted = new Set([...rules.keys()].map(key => key.split(':')[0]));
  for (const edge of physicalEdges) {
    const node = edge.to;
    if (!node.incoming) node.incoming = [];
    node.incoming.push(edge);
  }
  function continuation(edge) {
    const via = edge.to;
    if (via.tags.barrier || via.tags.highway === 'traffic_signals' || restricted.has(String(via.id))) return;
    let next;
    for (const other of edges.get(via.id) || []) {
      if (other.to === edge.from) continue;
      if (next) return;
      next = other;
    }
    if (!next || next.name !== edge.name || next.highway !== edge.highway ||
        next.level !== edge.level || next.oneWay !== edge.oneWay ||
        via.incoming.some(other => other !== edge && other.from !== next.to)) return;
    // Two distinct unnamed ways meeting at a sharp angle can be an
    // independent detour. Do not combine them into one closed loop.
    if (!edge.oneWay && !edge.name && edge.way !== next.way &&
        Math.abs(turnAngle(bearing(edge.from,via),bearing(via,next.to))) > 50) return;
    return next;
  }
  for (const edge of physicalEdges) {
    const next = continuation(edge);
    if (next) { edge.next = next; next.hasPrevious = true; }
  }
  let count = 0;
  function assign(first) {
    if (first.section) return;
    count++;
    for (let edge = first; edge && !edge.section; edge = edge.next) edge.section = count;
  }
  for (const edge of physicalEdges) if (!edge.hasPrevious) assign(edge);
  for (const edge of physicalEdges) assign(edge); // closed rings
  // Keep incoming edges for reverse search. Endpoint connectors stay local to each query.
  for (const edge of physicalEdges) edge.next = undefined;
  return count;
}

// This key must retain direction, unlike the overlap penalty for alternatives.
function directedKey(edge) {
  return edge.way + ':' + edge.physicalFrom + ':' + edge.physicalTo;
}

function samePoint(a,b) {
  return a && a.id === b.id && a.longitude === b.longitude && a.latitude === b.latitude &&
    a.name === b.name && a.tags === b.tags;
}

// Match one nearest side per direction. The cross product is negative
// on the right-hand side of a directed centerline (right-hand traffic).
function anchors(choices, directions, both, kind) {
  const sorted = choices.sort((a,b) => {
    const gap = a.distance - b.distance;
    if (Math.abs(gap) > 1e-6) return gap;
    const side = Math.sign(a.side) - Math.sign(b.side);
    if (side) return side;
    const interior = c => c.fraction > 0 && c.fraction < 1;
    return Number(interior(b))-Number(interior(a)) ||
      a.edge.way-b.edge.way || a.edge.physicalFrom-b.edge.physicalFrom || a.edge.physicalTo-b.edge.physicalTo;
  });
  const selected = new Map();
  const add = c => { if (c) selected.set(c.edge.section,c.edge); };
  const groups = [];
  if (kind === 'both') {
    const sides = sorted.filter(c => c.edge.kind === 'side');
    let mains = sorted.filter(c => c.edge.kind === 'main');
    if (!mains.length && sides.length) {
      mains = sorted.filter(c => c.edge.kind === 'unknown' && matchesFrontageName(c.edge, sides[0].edge));
    }
    if (mains.length) groups.push(mains);
    if (sides.length) groups.push(sides);
  }
  for (const group of groups.length ? groups : [sorted]) {
    const nearest = group[0];
    const sameRoad = c => {
      const a=nearest.edge, b=c.edge;
      return a.level===b.level && a.kind===b.kind &&
        (a.name && b.name ? a.name===b.name : a.way===b.way ||
          (a.oneWay && b.oneWay && !a.name && !b.name && a.highway===b.highway));
    };
    if (directions.length) {
      for (const dir of directions) {
        const aligned = group.filter(c=>c.heading===dir);
        // Opposite halves belong to the same road. A separately specified
        // crossing direction can describe an additional road at the junction.
        const paired = directions.some(d=>Math.abs(turnAngle(d,dir))===180);
        add(paired && Math.abs(turnAngle(dir,nearest.heading))===180 ? aligned.find(sameRoad) : aligned[0]);
      }
    } else {
      add(nearest);
      if (both) add(group.find(c=>sameRoad(c) && Math.abs(turnAngle(nearest.angle,c.angle))>=140));
      else if (!nearest.edge.oneWay && Math.abs(nearest.side)<1e-6) {
        // Exactly on a shared centerline, neither direction is nearer.
        add(group.find(c=>c.edge.way===nearest.edge.way && c.edge.from===nearest.edge.to && c.edge.to===nearest.edge.from));
      }
    }
  }
  return [...selected.values()];
}

// First keep the section(s) identified by the original metadata. Only
// then pair them. Expanding the heading before choosing an anchor can
// silently release a restricted street in favor of an unrelated neighbor.
function selectSections({choices, directions, both, kind}) {
  function counterpart(a) {
    if (!a.oneWay) return choices.find(({edge:b}) =>
      a.way===b.way && a.from===b.to && a.to===b.from)?.edge;
    const dir = bearing(a.from,a.to);
    let opposite;
    for (const c of choices) {
      const b = c.edge;
      if (!b.oneWay || a.section===b.section || a.level!==b.level || a.kind!==b.kind ||
          a.name!==b.name || (!a.name && a.highway!==b.highway) ||
          Math.abs(turnAngle(dir,c.angle))<140) continue;
      if (!opposite || c.distance < opposite.distance) opposite = c;
    }
    return opposite?.edge;
  }
  let aligned = choices.filter(c=>c.aligned);
  if (directions.length === 1 && kind !== 'both' && aligned.length) {
    // A bridge with the same name may be closer than the other half of
    // the surface road. Resolve that ambiguity before using the label.
    const nearest = choices.reduce((a,b)=>a.distance <= b.distance ? a : b);
    const first = aligned.reduce((a,b)=>a.distance <= b.distance ? a : b);
    const road = nearest.edge;
    if (!nearest.aligned && road.oneWay && road.name && road.name === first.edge.name &&
        road.level !== first.edge.level && nearest.distance < first.distance && !counterpart(first.edge)) {
      const surface = aligned.filter(c=>c.edge.oneWay && c.edge.level === road.level &&
        c.edge.kind === road.kind && c.edge.name === road.name &&
        Math.abs(turnAngle(nearest.angle,c.angle)) >= 140);
      if (surface.length) aligned = surface;
    }
  }
  const selected = new Map();
  const add = edge => { if (edge) selected.set(edge.section,edge); };
  const seeds = aligned.length ? anchors(aligned,directions,both,kind)
    : anchors(choices,[],false,kind);
  for (const a of seeds) {
    add(a);
    // Pair the existing restriction on its own level. Never create
    // a reverse driving edge on a one-way street.
    add(counterpart(a));
  }
  // The reverse main section is a precaution for the main road only.
  // An opposite fallback when no heading matched cannot close a frontage.
  // A section can continue past the end of an expressway tag.
  const frontageSources = aligned.length && kind !== 'side'
    ? seeds.filter(edge => edge.canLink && edge.kind !== 'side') : [];
  return {targets:[...selected.values()], frontageSources};
}

// At this crossing each direction splits into two paths with the same
// entrance and exit. Only include the exact same-direction link that
// crosses the point, not other ramps, other levels or parallel streets.
const pairedLinks = new Map([
  ['SDNhb79TAl5AixB1YaE4v5FWfuULknMyyQgLtipdwb9XuOcb', new Map([
    [143752501,1469248091], [1114943163,1469248092],
  ])],
]);

function includePairedLinks(camera, info, targets) {
  const pairs = pairedLinks.get(camera.id);
  if (!pairs) return;
  for (const main of targets.slice()) {
    const way = pairs.get(main.way);
    if (!way || !main.canLink || main.highway !== 'secondary' || targets.some(edge => edge.way === way)) continue;
    const dir = bearing(main.from,main.to);
    const link = info.choices.find(c => c.edge.way === way && !c.edge.name &&
      c.edge.highway === 'secondary_link' && c.edge.level === main.level &&
      c.edge.oneWay && c.fraction > 0 && c.fraction < 1 && Math.abs(turnAngle(dir,c.angle)) < 30);
    if (link) targets.push(link.edge);
  }
}

function attachAvoidance(graph, cameras) {
  const candidates = new Map(), bindings = new Map(), forbidden = new Map(), unresolved = new Map();
  function bind(camera, {targets, frontageSources}) {
    const binding = {camera, targets, frontageSources, keys:[]};
    bindings.set(camera.id, binding);
    for (const edge of targets) {
      let list = forbidden.get(edge.section);
      if (!list) forbidden.set(edge.section, list = []);
      list.push(binding);
    }
  }
  const changed = [];
  for (const camera of cameras) {
    const previous = graph.bindings?.get(camera.id);
    if (previous && samePoint(previous.camera,camera)) bind(camera,previous);
    else if (samePoint(graph.unresolved?.get(camera.id),camera)) unresolved.set(camera.id,camera);
    else changed.push(camera);
  }
  const review = createPointReviewer(cameras);
  const delta = graph.bindings ? createPointReviewer(changed) : review;
  if (changed.length) for (const edge of graph.physicalEdges) {
    delta.visitEdge(edge, (camera, projection, angle, directions, both, kind, heading, aligned) => {
      let info = candidates.get(camera.id);
      if (!info) candidates.set(camera.id, info = {choices:[],directions,both,kind});
      info.choices.push({...projection,edge,angle,heading,aligned});
    });
  }
  for (const camera of changed) {
    const info = candidates.get(camera.id);
    if (!info) { unresolved.set(camera.id,camera); continue; }
    const selection = selectSections(info);
    includePairedLinks(camera,info,selection.targets);
    bind(camera,selection);
  }
  // Keep the original anchors for point validation. A frontage edge can
  // be far from the point or cross a junction inside its main section.
  const frontage = new Map();
  if (forbidden.size) forEachRestrictedFrontage(graph.physicalEdges, edge => forbidden.has(edge.section), (main, side) => {
    for (const binding of forbidden.get(main.section)) {
      if (!binding.frontageSources.some(source => source.section === main.section)) continue;
      if (!frontage.has(side)) frontage.set(side, new Set());
      frontage.get(side).add(binding);
    }
  });
  let blockedEdges = 0;
  for (const edge of graph.physicalEdges) {
    const list = forbidden.get(edge.section);
    const linked = frontage.get(edge);
    edge.forbidden = !!list || !!linked;
    if (!edge.forbidden) continue;
    blockedEdges++;
    const key = directedKey(edge);
    for (const binding of list ?? []) binding.keys.push(key);
    for (const binding of linked ?? []) if (!list?.includes(binding)) binding.keys.push(key);
  }
  graph.unresolved = unresolved;
  graph.cameras = cameras;
  graph.allPoints = review;
  graph.bindings = bindings;
  graph.stats = {sections:graph.sections, boundPoints:bindings.size, blockedEdges};
}

function reviewPath(graph, path, route) {
  if (path.some(edge => edge.forbidden)) throw Error('路线包含已避让的有向路段');
  route.directedEdges = path.map(directedKey);
  const points = graph.allPoints.inspectPath(route, point => {
    const binding = graph.bindings.get(point.id);
    if (!binding) return;
    const {targets, keys, camera} = binding;
    return {id:point.id, keys, mode:'双向',
      source:[camera.longitude,camera.latitude,camera.name,camera.tags ?? ''],
      targets:targets.map(edge=>({key:directedKey(edge),
        from:[edge.from.longitude,edge.from.latitude], to:[edge.to.longitude,edge.to.latitude],
        name:edge.name, kind:edge.kind}))};
  });
  return {points, blockers:points.filter(p => p.matched)};
}

function prepareRoadGraph(elements, cameras, convert) {
  const points = new Map(), edges = new Map(), roadNodes = new Set();
  const { rules, unsupportedWays } = turnRules(elements);
  for (const node of elements) {
    if (node.type === 'node') points.set(node.id, { id: node.id, ...convert(node), tags: node.tags ?? {} });
  }
  // Keep signs with the cached graph so a worker can return just the ways
  // used by each candidate, including on a cache hit with no tile reads.
  const guidanceWays = new Map();
  let level, ref, canLink, minSecondsPerMeter = Infinity;
  function addEdge(from, to, way, name, kind, highway, speed, forward, laneCount, laneDirections, oneWay) {
    if (!from || !to) return;
    const meters = distance(from, to);
    if (meters < .05) return;
    minSecondsPerMeter = Math.min(minSecondsPerMeter, 3.6 / speed);
    const edge = { from, to, way, name, kind, highway, meters, forward, oneWay, level, ref, canLink,
      seconds: meters / speed * 3.6, physicalFrom: from.id, physicalTo: to.id, laneCount, laneDirections };
    if (!edges.has(from.id)) edges.set(from.id, []);
    edges.get(from.id).push(edge);
    roadNodes.add(from);
    roadNodes.add(to);
  }
  for (const { type, id, tags = {}, nodes = [] } of elements) {
    if (type !== 'way' || !driveable.test(tags.highway) || unsupportedWays.has(id) || !permitted(tags)) continue;
    if (['driveway', 'parking_aisle', 'drive-through', 'emergency_access'].includes(tags.service)) continue;
    const oneWay = tags['oneway:motorcar'] ?? tags['oneway:motor_vehicle'] ?? tags.oneway
      ?? (tags.junction === 'roundabout' || tags.highway === 'motorway' ? 'yes' : 'no');
    if (!['yes', '1', 'true', '-1', 'no', '0', 'false'].includes(oneWay)) continue;
    const name = tags['name:zh'] ?? tags.name ?? '';
    const kind = roadKind(name, tags.highway);
    const limit = Number(tags.maxspeed);
    const speed = Number.isFinite(limit) && limit > 0 ? limit : (/motorway|trunk/.test(tags.highway) ? 65 : /primary|secondary/.test(tags.highway) ? 40 : 25);
    level = [tags.layer ?? 0, tags.bridge || '', tags.tunnel || ''].join('/');
    ref = tags.ref;
    canLink = canLinkFrontage(tags, name);
    const directional = tags['destination:forward'] || tags['destination:backward'];
    guidanceWays.set(id, {type, id, tags, nodes:directional ? nodes : undefined});
    const isOneWay = !['no', '0', 'false'].includes(oneWay);
    const forward = directionLaneData(tags, true, isOneWay);
    const backward = directionLaneData(tags, false, isOneWay);
    for (let i = 1; i < nodes.length; i++) {
      const from = points.get(nodes[i - 1]), to = points.get(nodes[i]);
      if (oneWay !== '-1') {
        addEdge(from, to, id, name, kind, tags.highway, speed, true, forward.laneCount,
          i === nodes.length - 1 ? forward.directions : undefined, isOneWay);
      }
      if (!isOneWay || oneWay === '-1') {
        addEdge(to, from, id, name, kind, tags.highway, speed, false, backward.laneCount,
          i === 1 ? backward.directions : undefined, isOneWay);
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
  const graph = { points, edges, roadNodes, rules, physicalEdges, guidanceWays, bounds, minSecondsPerMeter, snaps:new Map() };
  graph.sections = buildSections(graph);
  attachAvoidance(graph,cameras);
  return graph;
}

// Choose the access side before optimizing travel time. The origin cannot
// teleport to a parallel carriageway or skip a mapped residential exit.
function departureCandidates(candidates, heading) {
  if (!candidates.length) return candidates;
  const angle = edge => bearing(edge.from,edge.to);
  const error = edge => Math.abs(turnAngle(heading,angle(edge)));
  const near = candidates[0];
  const aligned = Number.isFinite(heading)
    ? candidates.filter(c=>c.gap<=Math.min(12,near.gap+5) && error(c.edge)<=50) : [];
  if (aligned.length) {
    // Avoid departing on a distant parallel road just because it is faster.
    return aligned.filter(c=>c.gap<=aligned[0].gap+4);
  }
  const local = edge => /^(residential|living_street|service)$/.test(edge.highway);
  if (local(near.edge) && near.gap<=6 && near.edge.meters>=4
      && near.fraction>0 && near.fraction<1) {
    return candidates.filter(c=>c.gap<=near.gap+3);
  }
  // A pair must actually overlap across the road; adjacent bends and
  // junctions on the same way aren't evidence of a divided carriageway.
  const side = candidates.find(c=>c.edge.oneWay && c.gap<=near.gap+2
    && c.fraction>0 && c.fraction<1 && c.edge.meters>=4);
  if (!side) return candidates;
  const opposite = candidates.find(c=>{
    if (!c.edge.oneWay || c.edge.way===side.edge.way || c.gap<side.gap+3
        || c.gap>side.gap+45 || c.fraction<=0 || c.fraction>=1
        || (c.edge.name && side.edge.name && c.edge.name!==side.edge.name)
        || Math.abs(turnAngle(angle(side.edge),angle(c.edge)))<150) return false;
    const across=distance(c.snapped,side.snapped);
    return across>=4 && across<=45 && across+side.gap<=c.gap+3;
  });
  if (!opposite) return candidates;
  return candidates.filter(c=>c.gap<side.gap+3);
}

function searchRoads(origin, destination, {
  snapLimitMeters = 85, onProgress = () => {}, originHeading,
  penalties = new Map(), motorwayFactor = 1, weights, potential, arrivals,
}, widenEndpoints, graph) {
  const { points, roadNodes, rules, physicalEdges, bounds } = graph;
  // Virtual starts and finishes must be reachable from both searches.
  const connectors = new Map(), departures = new Map();
  const incoming = node => departures.get(node) ?? node.incoming ?? [];
  const outgoing = id => connectors.get(id) ?? graph.edges.get(id) ?? [];
  // A little padding lets places immediately beside a coverage edge snap to it.
  const outside = point => point.longitude < bounds.west - .002 || point.longitude > bounds.east + .002
    || point.latitude < bounds.south - .002 || point.latitude > bounds.north + .002;
  if (roadNodes.size && (outside(origin) || outside(destination))) {
    return { reason: 'OUTSIDE_LOCAL_COVERAGE', roadNodes: roadNodes.size };
  }
  onProgress({ stage: 'graph', nodes: roadNodes.size, directedEdges: physicalEdges.length, ...graph.stats });

  const nearest = place => {
    if (!graph.snaps.has(place)) {
      let gap = Infinity;
      const nearby = [];
      for (const edge of physicalEdges) {
        const candidate = project(place, edge);
        gap = Math.min(gap, candidate.gap);
        if (candidate.gap > snapLimitMeters) continue;
        // Wide snaps for nearby endpoints must never swap the two ends
        // and offer a backwards trip on the unrestricted carriageway.
        const opposite = place === origin ? destination : origin;
        if (candidate.gap > 3 && candidate.gap > distance(opposite,candidate.snapped) + 2) continue;
        nearby.push(candidate);
      }
      nearby.sort((a,b) => a.gap - b.gap);
      const candidates = place === origin ? departureCandidates(nearby.slice(0,64),originHeading)
        : nearby.slice(0,64);
      graph.snaps.set(place, {gap:candidates[0]?.gap ?? gap, candidates});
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
    ...edge, from, to, meters: edge.meters * proportion, seconds: edge.seconds * proportion,
  });
  for (const [index, item] of endSnap.candidates.entries()) {
    const { edge, snapped, gap, fraction } = item;
    if (fraction <= 0.0001 || fraction >= 0.9999) {
      const node = fraction <= 0.0001 ? edge.from : edge.to;
      finishes.set(node, Math.min(gap, finishes.get(node) ?? Infinity));
      continue;
    }
    const node = { ...snapped, id: 'end-' + index, tags: {} };
    const arrival = shortEdge(edge, edge.from, node, fraction);
    if (!connectors.has(edge.from.id)) connectors.set(edge.from.id, [...outgoing(edge.from.id)]);
    connectors.get(edge.from.id).push(arrival);
    node.incoming = [arrival];
    finishes.set(node, gap);
  }
  // A state means the vehicle has just traversed this directed edge. Its
  // time belongs to the forward label, never to the backward label.
  const frontier = () => ({queue:new RouteQueue(), cost:new Map(), parent:new Map(), visited:0});
  const forward = frontier(), backward = frontier();
  let selected, selectedCost = Infinity, excluded = 0;
  const reportSearch = () => onProgress({stage:'search', algorithm:'bidirectional-a-star',
    visited:forward.visited+backward.visited, forwardVisited:forward.visited, backwardVisited:backward.visited, excluded});
  function offer(side, edge, seconds, previous) {
    if (edge.forbidden) { excluded++; return; }
    if (seconds >= (side.cost.get(edge) ?? Infinity)) return;
    side.cost.set(edge, seconds);
    if (previous) side.parent.set(edge, previous);
    const other = side === forward ? backward : forward;
    const combined = seconds + (other.cost.get(edge) ?? Infinity);
    if (combined < selectedCost) {
      selected = edge;
      selectedCost = combined;
    }
    const bias = potential(edge.to) * Math.min(1,motorwayFactor);
    side.queue.push(edge, seconds + (side === forward ? bias : -bias), seconds);
  }
  // Access costs guide the endpoint projections only. Do not add these
  // synthetic costs to elapsed driving time or the final ETA comparison.
  const gapCost = 4;
  const estimatedDelay = edge => {
    if (!weights) return 0;
    const key = directedKey(edge), sample = weights.get(key);
    if (!sample) return 0;
    const entry = arrivals?.get(key);
    if (Number.isFinite(sample.remaining) && entry === undefined) return 0;
    return edge.seconds * slowdown(sample, entry ?? 0);
  };
  const travelCost = edge => {
    const base = /^motorway(_link)?$/.test(edge.highway) ? edge.seconds * motorwayFactor : edge.seconds;
    const cost = base + estimatedDelay(edge);
    return penalties.size ? cost * (1 + (penalties.get(segmentKey(edge)) ?? 0)) : cost;
  };
  const startCost = (edge, gap) => {
    if (!Number.isFinite(originHeading)) return travelCost(edge) + gap * gapCost;
    const east = (edge.to.longitude - edge.from.longitude) * Math.cos(edge.from.latitude * Math.PI / 180);
    const north = edge.to.latitude - edge.from.latitude;
    const bearing = Math.atan2(east, north) * 180 / Math.PI;
    const difference = Math.abs((bearing - originHeading + 540) % 360 - 180);
    // Prefer the carriageway the device is moving along, with a tolerance for bends.
    return travelCost(edge) + gap * gapCost + Math.max(0, difference - 35) * 1.5;
  };
  const forwardDeparture = Number.isFinite(originHeading) && startSnap.candidates.some(c=>
    c.gap<=12 && Math.abs(turnAngle(originHeading,bearing(c.edge.from,c.edge.to)))<=50);
  for (const [index, { edge, snapped, gap, fraction }] of startSnap.candidates.entries()) {
    if (fraction <= 0.0001 || fraction >= 0.9999) {
      const node = fraction <= 0.0001 ? edge.from : edge.to;
      for (const next of outgoing(node.id)) {
        if (forwardDeparture && Math.abs(turnAngle(originHeading,bearing(next.from,next.to)))>50) continue;
        offer(forward, next, startCost(next, gap));
      }
      continue;
    }
    const node = { ...snapped, id: 'start-' + index, tags: {} };
    const departure = shortEdge(edge, node, edge.to, 1 - fraction);
    if (!departures.has(edge.to)) departures.set(edge.to, [...incoming(edge.to)]);
    departures.get(edge.to).push(departure);
    offer(forward, departure, startCost(departure, gap));
    for (const target of endSnap.candidates) {
      if (target.edge !== edge || target.fraction <= fraction || target.fraction >= 0.9999) continue;
      const directEnd = { ...target.snapped, id: 'direct-' + index + '-' + target.fraction, tags: {} };
      finishes.set(directEnd, target.gap);
      const direct = shortEdge(edge, node, directEnd, target.fraction - fraction);
      directEnd.incoming = [direct];
      offer(forward, direct, startCost(direct, gap));
    }
  }
  for (const [node, gap] of finishes) {
    for (const edge of incoming(node)) offer(backward, edge, gap * gapCost);
  }
  function permitsTurn(edge, next) {
    const tags = edge.to.tags;
    if (next.physicalTo === edge.physicalFrom || !permitted(tags) ||
        (tags.barrier && !publicValues.has(tags.motor_vehicle ?? tags.access)
      && !['cattle_grid', 'toll_booth', 'border_control', 'entrance'].includes(tags.barrier))) return false;
    const restrictions = rules.get(edge.to.id + ':' + edge.way);
    return !restrictions?.some(rule => rule.only ? !rule.ways.has(next.way) : !rule.uTurn && rule.ways.has(next.way));
  }
  function exitsAfter(edge) {
    return outgoing(edge.to.id).filter(next => permitsTurn(edge, next));
  }
  function turnDelay(incoming, next) {
    const wayChange = incoming.way === next.way ? 0 : 2;
    if (!hasSignal(incoming)) return wayChange;
    const approach = bearing(points.get(incoming.physicalFrom), incoming.to);
    const angle = turnAngle(approach, bearing(incoming.to, points.get(next.physicalTo)));
    // Estimate a modest delay for an at-grade right turn at a mapped signal.
    return wayChange + (angle >= 35 && angle <= 135 ? 12 : 0);
  }

  // Opposite potentials cancel at a meeting edge. Until the two minima
  // sum to the best complete cost, an earlier meeting can still be beaten.
  while (forward.queue.min + backward.queue.min < selectedCost) {
    const side = forward.queue.min <= backward.queue.min ? forward : backward;
    const {edge, cost} = side.queue.pop();
    if (cost !== side.cost.get(edge)) continue;
    side.visited++;
    if ((forward.visited + backward.visited) % 500 === 0) reportSearch();
    if (side === forward) {
      for (const next of outgoing(edge.to.id)) {
        if (permitsTurn(edge, next)) offer(side, next, cost + travelCost(next) + turnDelay(edge, next), edge);
      }
    } else {
      // Traverse the transpose, evaluating each turn in its real driving order.
      const through = cost + travelCost(edge);
      for (const prev of incoming(edge.from)) {
        if (permitsTurn(prev, edge)) offer(side, prev, through + turnDelay(prev, edge), edge);
      }
    }
  }
  reportSearch();
  if (!selected) return { reason: 'NO_CLEAR_CONNECTED_ROUTE', roadNodes: roadNodes.size };
  const path = [];
  for (let edge = selected; edge; edge = forward.parent.get(edge)) path.push(edge);
  path.reverse();
  for (let edge = backward.parent.get(selected); edge; edge = backward.parent.get(edge)) path.push(edge);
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
    roadNames: ['', ...path.map(edge => edge.name)], roadLaneCounts: [undefined, ...path.map(edge => edge.laneCount)], roadClasses: ['unknown', ...path.map(edge => edge.kind)] };
  const {points:reviewPoints, blockers} = reviewPath(graph,path,route);
  onProgress({ stage: 'review', blockers: blockers.length });
  let congestionSeconds = 0, durationSeconds = 0, arterialMeters = 0;
  const segments = [];
  const segmentSeconds = path.map((edge, index) => {
    const turn = index ? turnDelay(path[index - 1], edge) : 0;
    const entry = durationSeconds + turn;
    const key = weights && directedKey(edge), sample = weights?.get(key);
    const extra = edge.seconds * slowdown(sample, entry);
    const seconds = turn + edge.seconds + extra;
    congestionSeconds += extra;
    durationSeconds += seconds;
    const segment = {key:segmentKey(edge), meters:edge.meters};
    if (Number.isFinite(sample?.remaining)) Object.assign(segment,{sampleKey:key, entry});
    segments.push(segment);
    if (/^(motorway|trunk|primary)(_link)?$/.test(edge.highway)) arterialMeters += edge.meters;
    return seconds;
  });
  const distanceMeters = path.reduce((sum, edge) => sum + edge.meters, 0);
  const guidanceElements = [...new Set(path.map(edge => graph.guidanceWays.get(edge.way)))];
  for (const {from} of path) {
    if (from.tags.highway === 'motorway_junction') guidanceElements.push({type:'node',id:from.id,tags:from.tags});
  }
  return { route, blockers, points:reviewPoints, junctions, guidanceElements, trafficSignals, distanceMeters,
    baseSegmentSeconds: path.map(edge => edge.seconds), weightsActive: !!weights, congestionSeconds,
    durationSeconds, segmentSeconds,
    originGapMeters: distance(origin, coordinates[0]), destinationGapMeters: distance(destination, coordinates[coordinates.length - 1]),
    roadNodes: roadNodes.size, _segments:segments, _arterialShare:arterialMeters / Math.max(1,distanceMeters) };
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

async function routeFromTileFiles(cameras, origin, destination, { onProgress = () => {}, fetchTile, originHeading, alternativeCount = 1, cache, edgeWeights } = {}) {
  // Do not load a second, much wider corridor just to fill optional slots.
  const enough = Math.min(2,alternativeCount);
  const weights = snapshotWeights(edgeWeights);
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
    const area = roadTileKeys(manifest, origin, destination, longitudePadding, latitudePadding);
    const signature = (manifest.sourceSHA256 || '') + ':' + area.join(',');
    const options = {snapLimitMeters:240,onProgress,originHeading,alternativeCount,weights};
    if (cache?.graph && cache.signature === signature) {
      const graph = cache.graph;
      if (graph.cameras !== cameras) attachAvoidance(graph,cameras);
      onProgress({stage:'reuse',tiles:area.length});
      const candidate = routeOnGraph(graph,origin,destination,options);
      if (candidate.route && !candidate.blockers.length) {
        result = candidate;
        if (result.distanceMeters < longRouteMeters && (result.alternatives?.length ?? 1) >= enough) break;
      } else if (!result.route) result = candidate;
      continue;
    }
    const keys = area.filter(key => !loaded.has(key));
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
    if (cache) cache.graph = null;
    const graph = prepareRoadGraph([...records.values()],cameras,toGcj02);
    if (cache && graph.physicalEdges.length <= 60000) {
      cache.graph = graph;
      cache.signature = signature;
    }
    const candidate = routeOnGraph(graph,origin,destination,options);
    if (!result.route || (candidate.route && !candidate.blockers.length)) result = candidate;
    if (result.route && !result.blockers.length && result.distanceMeters < longRouteMeters
        && (result.alternatives?.length ?? 1) >= enough) break;
  }
  return result;
}

module.exports = { maxRouteChoices, toGcj02, routeOnLocalRoads, roadTileKeys, routeFromTileFiles };
