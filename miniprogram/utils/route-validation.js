const {createPointReviewer, createRouteReplay} = require('../engine/route-planner');

function validPoint(p) {
  return Number.isFinite(p?.longitude) && Math.abs(p.longitude) <= 180
    && Number.isFinite(p.latitude) && Math.abs(p.latitude) <= 85;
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
  return createPointReviewer(cameras);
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

function validLevel(level) {
  return level == null || (['bridge','tunnel','surface','unknown'].includes(level.kind)
    && typeof level.ramp === 'boolean' && (level.layer === null || Number.isSafeInteger(level.layer)));
}

function verifiedRoutes(result, review) {
  const routes = [];
  for (const candidate of result.alternatives ?? [result]) {
    if (!Array.isArray(candidate?.blockers) || candidate.blockers.length || !candidate.route) continue;
    const {coordinates, roadNames, roadClasses, roadLaneCounts = [], roadLevels, roadContext} = candidate.route;
    if (!Array.isArray(coordinates) || coordinates.length < 2 || !coordinates.every(validPoint)
        || !Array.isArray(roadNames) || !Array.isArray(roadClasses) || !Array.isArray(roadLaneCounts)
        || (roadLevels !== undefined && (!Array.isArray(roadLevels) || roadLevels.length !== coordinates.length
          || !roadLevels.every(validLevel)))
        || (roadContext !== undefined && (!roadContext || !Array.isArray(roadContext.points)
          || !roadContext.points.every(validPoint) || !Array.isArray(roadContext.roads)
          || roadContext.roads.some(road => !validPoint(road?.from) || !validPoint(road?.to)
            || typeof road.name !== 'string' || !['main','side','unknown'].includes(road.kind) || !validLevel(road.level))))
        || roadNames.length !== coordinates.length || roadClasses.length !== coordinates.length
        || !roadNames.every(name => typeof name === 'string')
        || !Number.isFinite(candidate.durationSeconds) || candidate.durationSeconds < 0) continue;
    const reviewPoints = review.inspect(candidate.route);
    if (reviewPoints.some(p => p.matched)) continue;
    const replay = createRouteReplay(coordinates, roadNames, roadClasses);
    if (!replay) continue;
    routes.push({
      coordinates, roadNames, roadClasses, roadLevels, roadContext,
      roadLaneCounts, roadSections:roadSections(roadNames,roadLaneCounts),
      ruralMeters:candidate.ruralMeters, turns:replay.turns, distanceMeters:replay.length, durationSeconds:candidate.durationSeconds,
      junctions:candidate.junctions, trafficSignals:candidate.trafficSignals, segmentSeconds:candidate.segmentSeconds,
      originGapMeters:candidate.originGapMeters, destinationGapMeters:candidate.destinationGapMeters, reviewPoints,
    });
  }
  return routes.slice(0,2);
}

module.exports = {verifyCameras, verifiedRoutes};
