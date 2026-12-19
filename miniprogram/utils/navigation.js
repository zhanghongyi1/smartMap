const { createRouteReplay, simulationSpeedMetersPerSecond } = require('../engine/route-planner');

const turnAudio = {'左转':'left', '右转':'right', '掉头':'uturn'};
const maneuverAudio = {
  ...turnAudio, 调头:'uturn', 偏左转:'keep-left', 偏右转:'keep-right',
  走左侧分岔:'fork-left', 走右侧分岔:'fork-right', 走中间分岔:'fork-middle',
  走右转专用道:'right-lane', 进入环岛:'roundabout', 驶入匝道:'ramp', 匝道:'ramp',
  驶入主路:'main-road', 汇入主路:'main-road', 驶入辅路:'side-road', 汇入辅路:'side-road',
};
const simulationRate = 5;
const maxFixAge = 15000;

const meters = (a, b) => Math.hypot((a.latitude-b.latitude)*111195,
  (a.longitude-b.longitude)*111195*Math.cos(a.latitude*Math.PI/180));

function usableFix(fix, now = Date.now()) {
  const time = fix?.timestamp ?? now;
  return Number.isFinite(fix?.latitude) && Number.isFinite(fix?.longitude)
    && fix.accuracy > 0 && fix.accuracy <= 50
    && time >= now - maxFixAge && time <= now + 5000;
}

function withMotion(fix, previous) {
  const timestamp = fix.timestamp ?? Date.now();
  const course = fix.heading ?? fix.course;
  const canInfer = previous && timestamp > previous.timestamp && timestamp - previous.timestamp <= 6000
    && fix.accuracy > 0 && fix.accuracy <= 20 && previous.accuracy > 0 && previous.accuracy <= 20
    && meters(fix, previous) >= Math.max(12, fix.accuracy + previous.accuracy);
  const heading = Number.isFinite(course) && course >= 0 && course < 360 ? course
    : canInfer ? (360 + Math.atan2(
      (fix.longitude - previous.longitude) * Math.cos(fix.latitude * Math.PI / 180),
      fix.latitude - previous.latitude,
    ) * 180 / Math.PI) % 360 : undefined;
  return {...fix, timestamp, heading};
}

function planningHeading(fix) {
  if (!usableFix(fix) || !Number.isFinite(fix.accuracy) || fix.accuracy > 30
      || !Number.isFinite(fix.speed) || fix.speed < 1.39) return undefined;
  const precision = fix.headingAccuracy ?? fix.courseAccuracy;
  if (precision != null && (!Number.isFinite(precision) || precision < 0 || precision > 30)) return undefined;
  const heading = fix.heading ?? fix.course;
  return Number.isFinite(heading) && heading >= 0 && heading < 360 ? heading : undefined;
}

function destinationNotice(route) {
  return route.destinationGapMeters >= 80
    ? '已到达驾车终点，距目的地约 ' + Math.round(route.destinationGapMeters) + ' 米，请确认入口。'
    : '已到达路线终点';
}

function createTripProgress(route, length) {
  const stops = [];
  let distance = 0;
  let seconds = 0;
  const hasSegmentTimes = route.segmentSeconds?.length === route.coordinates.length - 1
    && route.segmentSeconds.every(value => Number.isFinite(value) && value >= 0);
  for (let index = 1; index < route.coordinates.length; index++) {
    const step = meters(route.coordinates[index], route.coordinates[index - 1]);
    const time = hasSegmentTimes ? route.segmentSeconds[index - 1] : 0;
    if (step > 0) stops.push({distance, seconds, step, time, road:route.roadNames?.[index] || ''});
    distance += step;
    seconds += time;
  }
  return progress => {
    const remaining = Math.max(0, length - progress);
    let low = 0, high = stops.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const stop = stops[middle];
      if (progress >= stop.distance + stop.step) low = middle + 1;
      else high = middle;
    }
    const stop = stops[low];
    const remainingSeconds = stop && hasSegmentTimes
      ? Math.max(0, seconds - stop.seconds - stop.time * Math.max(0, progress - stop.distance) / stop.step)
      : (route.durationSeconds || 0) * remaining / Math.max(1, length);
    return {progress, length, remaining, remainingSeconds, currentRoad:stop?.road || ''};
  };
}

function createRouteCues(route, length, range = 250) {
  const junctions = [...(route.junctions || [])].sort((a, b) => a.distance - b.distance);
  const signals = [...(route.trafficSignals || [])].sort((a, b) => a - b);
  const junctionManeuvers = junctions.flatMap(junction => {
    const guidance = junction.connection?.direction || junction.fork;
    const direction = guidance || junction.branches?.find(branch => branch.selected)?.direction;
    if (!direction || direction === '直行') return [];
    const nearby = route.turns.filter(turn => Math.abs(turn.distance - junction.distance) <= 22);
    if ((!guidance && nearby.some(turn => turn.direction === direction))
        || (direction === '分岔直行' && nearby.some(turn => ['左转', '右转', '掉头'].includes(turn.direction)))
        || nearby.some(turn => turn.roadTransition)) return [];
    return [{distance:junction.distance, direction, roadName:junction.connection?.roadName || '', guidance}];
  });
  const visualTurns = route.turns.filter(turn => turn.direction !== '直行' &&
    (turn.roadTransition || !junctionManeuvers.some(junction =>
      junction.guidance && junction.guidance !== '分岔直行' && Math.abs(turn.distance - junction.distance) <= 22)))
    .concat(junctionManeuvers).sort((a, b) => a.distance - b.distance);
  // Use the same junction decisions as the maneuver card, including selected branches.
  const turns = visualTurns.filter(turn => maneuverAudio[turn.direction]);
  const announced = new Map(), executed = new Set();
  return (progress, speed = 0, fixAge = 0, accuracy = 0, playbackRate = 1, voiceRate = 1) => {
    const turn = turns.find(item => item.distance > progress);
    const next = visualTurns.find(item => item.distance > progress);
    const junction = junctions.find(item => item.distance - progress >= 5 && item.distance - progress <= range
      && (item.lanes?.length || item.branches?.length >= 3 || item.connection || item.fork
        || item.branches?.some(branch => branch.selected && branch.direction !== '直行')));
    const signal = signals.find(distance => distance - progress >= 5 && distance - progress <= range);
    const lanes = junction?.lanes || [];
    const laneText = lanes.map((lane, index) =>
      `${index + 1}.${lane.directions.join('/') || '方向未知'}${lane.selected ? '（推荐）' : ''}`).join(' · ');
    const junctionDirection = junction?.connection?.direction || junction?.fork;
    const maneuver = next ? {
      direction:next.direction, road:next.roadName || '', meters:Math.ceil(next.distance - progress),
      instruction:next.roadTransition && next.direction !== `驶入${next.roadTransition}`
        ? `${next.direction}，驶入${next.roadTransition}` : next.direction,
    } : null;
    // Match the 22 m junction tolerance used when merging turns and branches.
    const prepareLeft = next?.direction === '左转' && maneuver.meters <= 250
      && next.distance - progress - speed * fixAge > Math.max(60, speed * 5)
      && !junctions.some(item => item.distance > progress && item.distance < next.distance - 22)
      && (signal === undefined || signal >= next.distance - 22);
    const guidance = {
      prepareLeft,
      maneuver, junctionMeters:junction ? Math.ceil(junction.distance - progress) : 0,
      lanes, laneText, signalMeters:signal === undefined ? 0 : Math.ceil(signal - progress),
      branches:lanes.length ? [] : (junction?.branches || []).map(branch => ({
        ...branch, direction:branch.selected && junctionDirection ? junctionDirection : branch.direction,
      })),
    };
    if (!turn) return {...guidance, text:`沿路线行驶，剩余约${Math.round(Math.max(0, length - progress))}米`};

    const direction = turn.direction;
    const instruction = turn.roadTransition && direction !== `驶入${turn.roadTransition}`
      ? `${direction}，驶入${turn.roadTransition}` : direction;
    const type = maneuverAudio[direction];
    const remaining = turn.distance - progress - speed * fixAge;
    // The simulated vehicle advances faster than the audio. Reserve wall-clock
    // time for playback without multiplying the route progress a second time.
    const playbackSpeed = speed * playbackRate;
    const preparation = /匝道|汇入|分岔|[掉调]头|专用道/.test(direction);
    const previewDistance = Math.max(prepareLeft ? 250 : preparation ? 200 : 150, speed * (preparation ? 15 : 12),
      playbackSpeed * (preparation ? 6 : 4.5) / voiceRate) + Math.min(25, accuracy);
    const executionDistance = Math.max(Math.min(80, Math.max(25, speed * 4)),
      playbackSpeed * (preparation ? 2.8 : 2) / voiceRate);
    let audio;
    if (remaining <= executionDistance && !executed.has(turn)) {
      executed.add(turn);
      // A short approach may have started its preview only one frame ago.
      // Do not cut off that instruction with a second clip for the same turn.
      const previewAt = announced.get(turn);
      if (previewAt === undefined || progress - previewAt >= playbackSpeed * (preparation ? 2.4 : 1.5) / voiceRate) {
        audio = `now-${type}`;
      }
      announced.set(turn, progress);
    } else if (remaining <= previewDistance && !announced.has(turn)) {
      announced.set(turn, progress);
      audio = type;
    }
    return {
      ...guidance,
      text:`前方约${Math.round(turn.distance-progress)}米${instruction} ${turn.roadName || ''}`.trim(), audio,
    };
  };
}

function routeDetails(route, progress = 0) {
  const cue = createRouteCues(route, route.distanceMeters, 350)(progress);
  const {maneuver, junctionMeters, branches, laneText, signalMeters} = cue;
  return {maneuver, junctionMeters, branches, laneText, signalMeters};
}

function createSimulation(route) {
  const replay = createRouteReplay(route.coordinates);
  if (!replay) throw Error('路线数据不完整，请重新规划');
  const cueAt = createRouteCues(route, replay.length);
  const tripAt = createTripProgress(route, replay.length);
  return (elapsedMs, rate = simulationRate, playbackRate = rate, voiceRate = 1) => {
    const distance = Math.min(replay.length, elapsedMs / 1000 * simulationSpeedMetersPerSecond * rate);
    const position = replay.pointAt(distance);
    const cue = distance >= replay.length
      ? {text:destinationNotice(route), audio:'arrived', arrived:true}
      : cueAt(distance, simulationSpeedMetersPerSecond, 0, 0, playbackRate, voiceRate);
    return {position, bearing:replay.viewBearingAt(distance), ...tripAt(distance), ...cue};
  };
}

function createNavigation(route) {
  const points = route.coordinates, lengths = [0];
  const replay = createRouteReplay(points);
  for (let i=1;i<points.length;i++) lengths.push(lengths[i-1]+meters(points[i-1],points[i]));
  let progress=0, lastTime=0, matchedAt=0, unmatchedAt=null, offRoute=false, requestedReroute=false, arrived=false;
  const length = lengths[lengths.length - 1];
  const cueAt = createRouteCues(route, length);
  const tripAt = createTripProgress(route, length);
  return fix => {
    const now=Date.now(), time=fix.timestamp || now;
    if (arrived || time<=lastTime || !usableFix(fix, now)) return null;
    const elapsed=matchedAt ? (time-matchedAt)/1000 : Infinity;
    lastTime=time;
    let best=null;
    for(let i=1;i<points.length;i++) {
      const a=points[i-1], b=points[i], scale=111195*Math.cos(fix.latitude*Math.PI/180);
      const x=(b.longitude-a.longitude)*scale,y=(b.latitude-a.latitude)*111195;
      const t=Math.max(0,Math.min(1,((fix.longitude-a.longitude)*scale*x+(fix.latitude-a.latitude)*111195*y)/(x*x+y*y||1)));
      const distance=lengths[i-1]+t*(lengths[i]-lengths[i-1]);
      if (elapsed < 45 && (distance<progress-30 || distance>progress+Math.max(45,elapsed*45+fix.accuracy*2))) continue;
      const gap=meters(fix,{longitude:a.longitude+t*(b.longitude-a.longitude),latitude:a.latitude+t*(b.latitude-a.latitude)});
      const direction = Math.atan2(x, y) * 180 / Math.PI;
      const difference = Number.isFinite(fix.heading)
        ? Math.abs((direction - fix.heading + 540) % 360 - 180) : 0;
      const score = gap + difference / 12;
      if (gap <= Math.min(45, Math.max(12, fix.accuracy * 1.5)) && (!best || score < best.score)) {
        best = {score, distance};
      }
    }
    if (!best) {
      unmatchedAt ??= time;
      if (time - unmatchedAt < 3000) return null;
      const reroute = !!matchedAt && !requestedReroute && fix.accuracy <= 30;
      const cue = {text:'已偏离规划路线', audio:offRoute ? undefined : 'offroute', offRoute:true, reroute};
      offRoute = true;
      if (reroute) requestedReroute = true;
      return cue;
    }
    const speed = Number.isFinite(fix.speed) && fix.speed >= 0 ? fix.speed
      : elapsed >= 0.5 && elapsed <= 6 ? Math.min(45, Math.max(0, best.distance - progress)) / elapsed : 0;
    unmatchedAt=null; offRoute=false; requestedReroute=false; matchedAt=time;
    progress=elapsed < 45 ? Math.max(progress,best.distance) : best.distance;
    const end = points[points.length - 1];
    if (fix.accuracy<=20 && length-best.distance<=12 && meters(fix,end)<=Math.min(15,Math.max(8,fix.accuracy*1.25))) {
      arrived=true;
      return {...tripAt(length), position:end, bearing:replay?.viewBearingAt(length), text:destinationNotice(route),audio:'arrived',arrived:true};
    }
    return {...cueAt(progress, speed, Math.max(0, now - time) / 1000, fix.accuracy), ...tripAt(progress),
      position:replay?.pointAt(progress), bearing:replay?.viewBearingAt(progress)};
  };
}
module.exports={createNavigation, createSimulation, routeDetails, usableFix, withMotion, planningHeading, meters, maxFixAge};
