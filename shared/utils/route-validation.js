const {maxRouteChoices} = require('../engine/local-road-router');
const {createPointReviewer, createRouteReplay} = require('../engine/route-planner');

const {createJunctionIndex} = require('./junctions');
const {decisionTurns} = require('./road-ahead');

function validPoint(p) {
  return Number.isFinite(p?.longitude) && Math.abs(p.longitude) <= 180
    && Number.isFinite(p.latitude) && Math.abs(p.latitude) <= 85;
}

// Revision for cached favorites, including changes far from a partial edge.
// A point added beyond the displayed geometry can close the whole section.
function networkRevision(cameras) {
  let hash = 2166136261;
  for (const p of cameras) {
    const row = JSON.stringify([p.id,p.longitude,p.latitude,p.name,p.tags]);
    for (let i=0; i<row.length; i++) hash = Math.imul(hash ^ row.charCodeAt(i),16777619);
  }
  return [11,require('./road-manifest').sourceSHA256,cameras.length,hash >>> 0].join('/');
}

function verifyCameras(cameras) {
  const ids = new Set();
  if (!Array.isArray(cameras) || !cameras.length) throw Error('缺少避让点位数据，已停止规划。');
  for (const p of cameras) {
    if (!validPoint(p) || typeof p.id !== 'string' || !p.id.trim() || ids.has(p.id)
        || typeof p.name !== 'string' || (p.tags != null && typeof p.tags !== 'string')) {
      throw Error('避让点位数据无效，已停止规划。');
    }
    ids.add(p.id);
  }
  const review = createPointReviewer(cameras);
  review.revision = networkRevision(cameras);
  return review;
}

function roadSections(names, counts) {
  const sections = [];
  for (let i=1; i<names.length; i++) {
    const name = names[i] || '', laneCount = counts[i];
    if (!name && !laneCount) continue;
    const last = sections[sections.length-1];
    if (last && last.endIndex === i-1 && last.name === name && last.laneCount === laneCount) last.endIndex = i;
    else sections.push({startIndex:i-1, endIndex:i, name, laneCount});
  }
  return sections;
}

function verifiedRoutes(result, review) {
  const routes = [];
  for (const candidate of result.alternatives ?? [result]) {
    if (!Array.isArray(candidate?.blockers) || candidate.blockers.length || !candidate.route) continue;
    const {coordinates, roadNames, roadClasses, roadLaneCounts = []} = candidate.route;
    if (!Array.isArray(coordinates) || coordinates.length < 2 || !coordinates.every(validPoint)
        || !Array.isArray(roadNames) || !Array.isArray(roadClasses) || !Array.isArray(roadLaneCounts)
        || roadNames.length !== coordinates.length || roadClasses.length !== coordinates.length
        || !roadNames.every(name => typeof name === 'string')
        || !Number.isFinite(candidate.durationSeconds) || candidate.durationSeconds < 0) continue;
    const {directedEdges,bindings} = candidate.route;
    if (directedEdges !== undefined || bindings !== undefined) {
      if (!Array.isArray(directedEdges) || directedEdges.length !== coordinates.length-1 ||
          !directedEdges.every(k=>typeof k==='string') || !Array.isArray(bindings) ||
          new Set(bindings.map(b=>b?.id)).size !== bindings.length ||
          bindings.some(b=> !Array.isArray(b?.keys) || !b.keys.length || !Array.isArray(b.targets) || !b.targets.length ||
            !Array.isArray(b.source) || b.source.length !== 4 || b.mode !== '双向' ||
            b.targets.some(t=>!Array.isArray(t?.from) || !Array.isArray(t.to) || typeof t.name !== 'string' || !b.keys.includes(t.key)) ||
            b.keys.some(key=>typeof key!=='string' || directedEdges.includes(key)))) continue;
    }
    const reviewPoints = review.inspectPath(candidate.route);
    if (reviewPoints.some(p => p.matched)) continue;
    const replay = createRouteReplay(coordinates, roadNames, roadClasses, candidate);
    if (!replay) continue;
    const turns = decisionTurns({coordinates,roadNames,turns:replay.turns,junctions:candidate.junctions,
      trafficSignals:candidate.trafficSignals});
    const signs = createJunctionIndex();
    signs.collect(candidate.guidanceElements || []);
    const guidanceSteps = signs.steps({coordinates,roadNames,turns,directedEdges,junctions:candidate.junctions});
    routes.push({
      coordinates, roadNames, roadClasses, roadLaneCounts, directedEdges, bindings, networkRevision:review.revision, roadSections:roadSections(roadNames,roadLaneCounts),
      turns, guidanceSteps, distanceMeters:replay.length, durationSeconds:candidate.durationSeconds,
      junctions:candidate.junctions, trafficSignals:candidate.trafficSignals, segmentSeconds:candidate.segmentSeconds,
      baseSegmentSeconds:candidate.baseSegmentSeconds, weightsActive:!!candidate.weightsActive,
      congestionSeconds:Number.isFinite(candidate.congestionSeconds) ? Math.max(0,candidate.congestionSeconds) : 0,
      originGapMeters:candidate.originGapMeters, destinationGapMeters:candidate.destinationGapMeters, reviewPoints,
    });
  }
  return routes.sort((a,b)=>a.durationSeconds-b.durationSeconds).slice(0,maxRouteChoices);
}

module.exports = {verifyCameras, verifiedRoutes};
