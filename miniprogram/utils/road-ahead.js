// Road names are indexed by the END of each segment. Never use a cross street
// as a destination, or look through a second maneuver for a missing name.
function enrichTurns(turns, route, meters) {
  const segments = [];
  let distance = 0;
  for (let i = 1; i < route.coordinates.length; i++) {
    const size = meters(route.coordinates[i-1], route.coordinates[i]);
    if (size > 0) segments.push({at:distance, name:route.roadNames?.[i]?.trim() || '', size});
    distance += size;
  }
  let index = 0;
  return turns.map((turn,i) => {
    while (index < segments.length && segments[index].at < turn.distance - 1) index++;
    const from = segments[index-1]?.name;
    const limit = Math.min(turn.distance + 45, (turns[i+1]?.distance ?? Infinity) - 5);
    let road = turn.roadName?.trim() || '';
    if (!road && Math.abs((segments[index]?.at ?? Infinity) - turn.distance) < 1) {
      for (let j = index; j < segments.length && segments[j].at < limit; j++) {
        if (!segments[j].name) continue;
        if (segments[j].name !== from && segments[j].size >= 2) road = segments[j].name;
        break;
      }
    }
    return {...turn, roadName:road};
  });
}

function distanceText(m) {
  return m >= 1000 ? Math.round(m / 100) / 10 + '公里' : Math.max(1, Math.round(m / 5)) * 5 + '米';
}

function roadPhrase(turn, current) {
  if (turn?.step) {
    const {road,toward} = turn.step;
    return [road, toward && toward + '方向'].filter(Boolean).join(' · ');
  }
  if (!turn?.roadName) return '';
  if (turn.roadName === current || turn.direction === '保持在辅路') return '沿' + turn.roadName + '行驶';
  return '进入' + turn.roadName;
}

function aheadInfo(turn, detail, junctions, progress, current, length) {
  const at = turn?.distance ?? length;
  const through = junctions.find(j => j.distance >= progress+15 && j.distance <= progress+350 &&
    j.distance < at-22 && j.name && !j.fork && !j.connection &&
    j.branches?.some(b => b.selected && b.direction === '直行'));
  const cross = through ? {name:through.name, meters:Math.ceil(through.distance-progress)} : null;
  const following = detail?.following;
  const gap = following ? Math.round(following.distance-at) : 0;
  const after = turn?.step?.kind !== 'circleEnter' && gap >= 15 && gap <= 500 && at-progress <= 600
    ? '随后约' + distanceText(gap) + (following.step ? '，' + following.step.instruction : following.direction +
      (following.roadName && following.roadName !== turn.roadName ? '进入' + following.roadName : '')) : '';
  return {
    current, crossing:cross, junction:detail?.junctionName || '',
    road:roadPhrase(turn,current), after, signal:!!detail?.signal,
    remaining:distanceText(Math.max(0,length-progress)),
  };
}

// A long bend can cross the heading threshold even though there is no road
// choice. Only discard an inferred turn on a continuous, named, smooth arc.
function decisionTurns(route) {
  const {coordinates, roadNames, turns, junctions, trafficSignals} = route;
  if (!roadNames || !Array.isArray(junctions) || !Array.isArray(trafficSignals)) return turns;
  const byPoint = new Map(coordinates.map((p,i)=>[p.latitude+','+p.longitude,i]));
  const bearing = (a,b) => Math.atan2((b.longitude-a.longitude)*Math.cos(a.latitude*Math.PI/180),
    b.latitude-a.latitude) * 180 / Math.PI;
  return turns.filter(turn => {
    if (!turn.point || turn.roadName || turn.roadTransition || !['左转','右转'].includes(turn.direction)) return true;
    if (junctions.some(j=>Math.abs(j.distance-turn.distance)<=45)
        || trafficSignals.some(d=>Math.abs(d-turn.distance)<=45)) return true;
    const i = byPoint.get(turn.point.latitude+','+turn.point.longitude);
    if (i === undefined || i < 2 || i+2 >= coordinates.length || !roadNames[i]) return true;
    const sign = turn.direction === '左转' ? -1 : 1;
    let previous;
    for (let k=i-1;k<=i+2;k++) {
      if (roadNames[k] !== roadNames[i]) return true;
      const heading = bearing(coordinates[k-1],coordinates[k]);
      if (previous !== undefined) {
        const delta = sign * ((heading - previous + 540) % 360 - 180);
        if (delta < 1 || delta > 18) return true;
      }
      previous = heading;
    }
    return false;
  });
}

module.exports = {enrichTurns, aheadInfo, decisionTurns};
