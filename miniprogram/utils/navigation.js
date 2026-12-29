const { createRouteReplay, simulationSpeedMetersPerSecond } = require('../engine/route-planner');

const {actions:maneuverAudio, instructionFor, describeTurn, speechFor, chooseClips} = require('./spoken-guidance');
const voicePack = require('../guide-voice/index');
const {enrichTurns, aheadInfo, decisionTurns} = require('./road-ahead');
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
    if (step > 0) stops.push({distance, seconds, step, time, road:route.roadNames?.[index] || '', laneCount:route.roadLaneCounts?.[index]});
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
    return {progress, length, remaining, remainingSeconds, currentRoad:stop?.road || '', currentLaneCount:stop?.laneCount};
  };
}

// Add signposted maneuvers to the display timeline without changing the
// verified path or a cached favorite. Internal roundabout bends are not turns.
function navigationDecisions(route) {
  const steps = route.guidanceSteps || [];
  const circles = steps.filter(step => step.until);
  const inside = d => circles.some(s => d > s.distance + .01 && d < s.until - .01);
  const entries = (route.junctions || []).filter(j => !inside(j.distance));
  for (const step of steps) {
    const i = entries.findIndex(j => Math.abs(j.distance - step.distance) < .01);
    const entry = i < 0 ? {branches:[]} : entries[i];
    entries[i < 0 ? entries.length : i] = {...entry, step, distance:step.distance,
      connection:{direction:step.command, roadName:step.road || step.toward}};
  }
  // The two graph nodes across a median represent a single maneuver.
  const crossings = route.turns.filter(t => Number.isFinite(t.medianEnd));
  const junctions = entries.flatMap(j => {
    const turn = crossings.find(t => j.distance >= t.distance-1 && j.distance <= t.medianEnd+1);
    if (!turn) return [j];
    if (j.distance > turn.distance+1) return [];
    return [{...j, connection:undefined, fork:undefined,
      branches:j.branches?.map(b=>b.selected ? {...b,direction:'掉头'} : b),
      lanes:j.lanes?.map(l=>({...l,selected:!!l.directions?.includes('掉头')}))}];
  }).sort((a, b) => a.distance - b.distance);
  const signals = [...(route.trafficSignals || [])].sort((a, b) => a - b);
  const turns = decisionTurns(route).filter(t => !inside(t.distance));
  const junctionManeuvers = junctions.flatMap(junction => {
    const guidance = junction.connection?.direction || junction.fork;
    const direction = guidance || junction.branches?.find(branch => branch.selected)?.direction;
    if (!direction || direction === '直行') return [];
    const nearby = turns.filter(turn => Math.abs(turn.distance - junction.distance) <= 22 ||
      (turn.transitionEnd && junction.distance >= turn.distance && junction.distance <= turn.transitionEnd+1));
    if ((!guidance && nearby.some(turn => turn.direction === direction))
        || (direction === '分岔直行' && nearby.some(turn => ['左转', '右转', '掉头'].includes(turn.direction)))
        || nearby.some(turn => turn.roadTransition)) return [];
    const same = nearby.find(turn => turn.direction === direction ||
      (direction === '走右转专用道' && turn.direction === '右转'));
    return [{distance:junction.distance, direction, step:junction.step, roadName:junction.connection?.roadName || same?.roadName || '', guidance}];
  });
  const rawTurns = turns.filter(turn => turn.direction !== '直行' &&
    (turn.roadTransition || !junctionManeuvers.some(junction =>
      junction.guidance && junction.guidance !== '分岔直行' && Math.abs(turn.distance - junction.distance) <= 22)))
    .concat(junctionManeuvers).sort((a, b) => a.distance - b.distance);
  return {junctions, signals, visualTurns:enrichTurns(rawTurns, route, meters)};
}

function previewTurns(route) {
  return route.guidanceSteps?.length ? navigationDecisions(route).visualTurns : route.turns;
}

function createRouteCues(route, length, range = 250) {
  const {junctions, signals, visualTurns} = navigationDecisions(route);
  // Use the same junction decisions as the maneuver card, including selected branches.
  const details = new Map(visualTurns.map((turn,i) => [
    turn, describeTurn(turn, visualTurns[i+1], junctions, signals),
  ]));
  const announced = new Map(), executed = new Set(), advanced = new Set();
  const far = new Set(), laneWarned = new Set();
  // Collapse the nodes of a divided intersection, and only say "straight" for a
  // selected straight branch. A signal by itself cannot tell us how to proceed.
  const isDirection = t => t?.direction === '左转' || t?.direction === '右转';
  const isTurn = t => isDirection(t) && !t.roadTransition;
  const between = (a,b) => junctions.some(j=>j.distance>a+22 && j.distance<b-22)
    || signals.some(d=>d>a+22 && d<b-22);
  for (const [i,t] of visualTurns.entries()) {
    if (!isTurn(t)) continue;
    const info = details.get(t);
    const prev = visualTurns[i-1];
    const last = junctions.filter(j=>j.distance < t.distance-22).pop();
    if (last && (!prev || last.distance > prev.distance+22)
        && t.distance-last.distance >= 45 && t.distance-last.distance <= 800
        && !between(last.distance,t.distance) && !last.connection && !last.fork
        && last.branches?.some(b=>b.selected && b.direction === '直行')) {
      info.approach = last.distance;
    }
    if (isTurn(prev) && t.distance-prev.distance >= 60 && t.distance-prev.distance <= 500
        && !between(prev.distance,t.distance)) details.get(prev).paired = t;
    // A very short connector can be crossed in one GPS update. For turns
    // inside the junction tolerance, require two separate selected branches.
    if (isTurn(prev)) {
      const gap = t.distance-prev.distance;
      const confirmed = step => junctions.some(j=>Math.abs(j.distance-step.distance)<=3
        && j.branches?.some(b=>b.selected && b.direction===step.direction));
      if (gap>=15 && gap<=45 && (gap>=25 || (confirmed(prev) && confirmed(t)))
          && !junctions.some(j=>j.distance>prev.distance+4 && j.distance<t.distance-4)
          && !signals.some(d=>d>prev.distance+4 && d<t.distance-4)) {
        details.get(prev).tightTurn = t;
      }
    }
  }
  return (progress, speed = 0, fixAge = 0, accuracy = 0, playbackRate = 1, voiceRate = 1, current = '') => {
    const next = visualTurns.find(item => item.distance > progress);
    const turn = next && maneuverAudio[next.direction] ? next : null;
    const detail = details.get(next);
    const junction = junctions.find(item => item.distance - progress >= 5 && item.distance - progress <= range
      && (!next || item.distance <= next.distance + 22)
      && (item.lanes?.length || item.laneCount || item.branches?.length >= 3 || item.connection || item.fork
        || item.branches?.some(branch => branch.selected && branch.direction !== '直行')));
    const signal = signals.find(distance => distance - progress >= 5 && distance - progress <= range);
    const lanes = junction?.lanes || [];
    const laneText = lanes.map((lane, index) =>
      `${index + 1}.${lane.directions.join('/') || '方向未知'}${lane.selected ? '（推荐）' : ''}`).join(' · ');
    const junctionDirection = junction?.connection?.direction || junction?.fork;
    const maneuver = next ? {
      direction:next.direction, road:next.step ? next.step.road : next.roadName || '', meters:Math.ceil(next.distance - progress),
      instruction:instructionFor(next),
    } : null;
    // Match the 22 m junction tolerance used when merging turns and branches.
    const turning = isTurn(next);
    const nextJunction = turning && maneuver.meters <= 250
      && next.distance - progress - speed * fixAge > Math.max(60, speed * 5)
      && !junctions.some(item => item.distance > progress && item.distance < next.distance - 22)
      && (signal === undefined || signal >= next.distance - 22);
    // A distance is still useful when a crossing intervenes, but do not call it the next turn.
    const turnRemaining = next ? next.distance - progress - speed * fixAge : 0;
    const fresh = fixAge <= 3 && accuracy <= 30;
    const approach = detail?.approach;
    const untilCrossing = approach === undefined ? -Infinity : approach - progress - speed * fixAge;
    const crossingLead = Math.max(70,speed*8);
    const beforeCrossing = untilCrossing > Math.max(5,speed*2.5)
      && untilCrossing <= crossingLead && !between(progress-22,approach);
    const canPrepare = turning && fresh && !detail.singleLane && turnRemaining > Math.max(80,speed*7);
    const prepareLane = canPrepare && (beforeCrossing || turnRemaining <= Math.max(250,speed*12)+Math.min(25,accuracy));
    const laneAlert = prepareLane && detail.paired && laneWarned.has(detail.paired)
      ? next.direction+'后，下个路口'+detail.paired.direction+'，请提前安全变道'
      : prepareLane
      ? (beforeCrossing ? '本路口直行，下个路口' + next.direction + '，'
          : nextJunction ? '下个路口' + next.direction + '，' : '') + '请提前安全变道' : '';
    const ahead = aheadInfo(next, detail, junctions, progress, current, length);
    const guidance = {
      ahead, step:next?.step,
      prepareLeft:nextJunction && next.direction === '左转', laneAlert, turnAt:next?.distance, then:detail?.then || null,
      maneuver, junctionMeters:junction ? Math.ceil(junction.distance - progress) : 0,
      lanes, laneCount:junction?.laneCount, laneText, signalMeters:signal === undefined ? 0 : Math.ceil(signal - progress),
      branches:lanes.length ? [] : (junction?.branches || []).map(branch => ({
        ...branch, direction:branch.selected && junctionDirection ? junctionDirection : branch.direction,
      })),
    };
    if (next && !turn) return {...guidance, text:('前方约' + maneuver.meters + '米' + maneuver.instruction)};
    if (!turn) {
      const text = (current ? '沿'+current+'行驶' : '沿路线行驶') + '，距驾车终点约' + ahead.remaining;
      return {...guidance,text};
    }

    const direction = turn.direction;
    const instruction = maneuver.instruction;
    const type = maneuverAudio[direction];
    const remaining = turnRemaining;
    if (remaining <= 0) return {...guidance, text:'正在确认路口位置'};
    // The simulated vehicle advances faster than the audio. Reserve wall-clock
    // time for playback without multiplying the route progress a second time.
    const playbackSpeed = speed * playbackRate;
    const switching = !!turn.roadTransition || type === 'main-road' || type === 'side-road';
    const preparation = switching || /匝道|汇入|分岔|[掉调]头|专用道/.test(direction);
    const rich = detail.then || detail.lane || detail.signal || turn.roadName || turn.roadTransition;
    const previewDistance = Math.max(switching || nextJunction || (detail.lane && detail.then) ? 250 : preparation || rich || detail.paired ? 200 : 150, speed * (preparation ? 15 : 12),
      Math.min(1000, playbackSpeed * (rich ? 9 : preparation ? 6 : 4.5) / voiceRate)) + Math.min(25, accuracy);
    // Allow six seconds at normal speed, plus a small position margin. At
    // higher simulation rates keep the existing wall-clock playback allowance.
    const finalLead = switching ? Math.min(140, Math.max(55,speed*5)) : turning ? Math.min(135,Math.max(40,speed*6) + Math.min(8,accuracy)) : Math.min(80,Math.max(25,speed*4));
    const executionDistance = Math.max(finalLead,
      playbackSpeed * (preparation ? 2.8 : 2) / voiceRate);
    let audio, stage;
    // Separate early orientation from preparation and the near-turn action.
    const highSpeedStep = speed >= 25 && ['exit','entrance','fork','ramp','up','down'].includes(turn.step?.kind);
    const advanceAt = highSpeedStep ? 1000 : Math.max(500, Math.min(900, speed*23));
    // Left/right prompts get a single preparation slot, then a short final cue.
    // Long-range information remains on the card and on explicit replay.
    const canOrient = !switching && !isDirection(turn) && type !== 'through' && playbackRate <= 1 && fixAge <= 3 && (turn.step || current || turn.roadName || detail.junctionName || detail.signal || detail.lane);
    const previousReady = approach !== undefined && canPrepare && !announced.has(turn) && playbackRate <= 1
      && voicePack.seconds['pass-straight'] && voicePack.seconds['next-junction'] && voicePack.seconds['change-lane'];
    const crossingDuration = previousReady ? ['pass-straight','next-junction','do-'+type,'change-lane']
      .reduce((sum,id)=>sum+(voicePack.seconds[id] || 0)+0.12,0.4) : 0;
    const crossingWindow = executionDistance + Math.max(1,playbackSpeed)*Math.max(6,crossingDuration)/voiceRate;
    const atPrevious = previousReady && beforeCrossing && remaining >= crossingWindow;
    // Leave room for the crossing instruction instead of starting a competing preview.
    const waitingForCrossing = previousReady && untilCrossing > Math.max(5,speed*2.5)
      && remaining - Math.max(0,untilCrossing-crossingLead) >= crossingWindow;
    // A sparse GPS update can jump over the whole pre-crossing window.
    const justPassed = previousReady && untilCrossing <= 0 && untilCrossing >= -Math.max(30,speed*3)
      && remaining >= crossingWindow && !between(progress-22,turn.distance);
    if (fixAge > 3 || ((switching || turn.step) && !fresh)) return {...guidance,text:'正在确认路口位置'};
    if (remaining <= executionDistance && !executed.has(turn)) {
      executed.add(turn);
      // A short approach may have started its preview only one frame ago.
      // Do not cut off that instruction with a second clip for the same turn.
      const previewAt = announced.get(turn);
      const minGap = switching ? Math.max(55,playbackSpeed*5/voiceRate)
        : turning && playbackRate <= 1 ? Math.max(25,playbackSpeed*3/voiceRate) : playbackSpeed * (preparation ? 2.4 : 1.5) / voiceRate;
      if (previewAt === undefined || progress - previewAt >= minGap) {
        audio = `now-${type}`;
      }
      announced.set(turn, progress);
    } else if (atPrevious || justPassed) {
      stage = atPrevious ? 'previous' : 'passed';
      announced.set(turn,progress);
      audio = type;
    } else if (!waitingForCrossing && remaining <= previewDistance && !announced.has(turn)) {
      announced.set(turn, progress);
      audio = type;
    } else if (canOrient && !announced.has(turn) && !advanced.has(turn) && remaining <= advanceAt
        && remaining >= previewDistance + Math.max(100,speed*9)) {
      advanced.add(turn);
      stage = 'advance';
      audio = type;
    } else if (canOrient && !turn.step && !far.has(turn) && !advanced.has(turn) && !announced.has(turn)
        && remaining <= 1000 && remaining >= Math.max(940,advanceAt+speed*12)) {
      far.add(turn);
      stage = 'far';
      audio = type;
    }
    function makePlan(now, stage) {
      const speech = speechFor(turn,detail,progress,remaining,playbackSpeed,voiceRate,now,signals,junctions);
      // Keep the short sequence together on the final approach. Never say
      // "30 metres" for a 15 m connector or issue a lane change between turns.
      if (detail.tightTurn) {
        speech.then = [];
        speech.thenRoad = '';
        if (now && fresh) {
          const gap = Math.round(detail.tightTurn.distance-turn.distance);
          speech.sequence = [gap < 25 ? 'after-turn' : 'then-'+(gap<=35 ? 30 : 40),
            'do-'+maneuverAudio[detail.tightTurn.direction]];
        }
      }
      speech.stage = stage || (speech.now ? 'now' : 'prepare');
      if (stage === 'advance' || stage === 'far') {
        speech.then = [];
        speech.thenRoad = '';
        speech.lane = '';
        speech.budget = Math.min(speech.budget,(remaining-(stage === 'far' ? advanceAt : previewDistance))/Math.max(1,playbackSpeed));
      }
      if (!speech.now && !switching && turn.roadName !== current) speech.namedTarget = turn.roadName;
      if (!now && !stage) {
        speech.window = Math.max(0,(remaining-executionDistance)/Math.max(1,playbackSpeed));
        speech.prepareLane = prepareLane && !laneWarned.has(turn);
        speech.nextJunction = speech.prepareLane && nextJunction;
        if (detail.paired && fresh && !laneWarned.has(detail.paired) && (!detail.then ||
            detail.paired.distance-turn.distance > Math.max(80,speed*7))) {
          speech.paired = 'do-' + maneuverAudio[detail.paired.direction];
          speech.thenRoad = detail.paired.roadName || '';
          speech.pairedLane = !details.get(detail.paired).singleLane && detail.paired.distance-turn.distance > Math.max(80,speed*7);
        }
      }
      if (stage === 'passed') {
        speech.prepareLane = true;
        speech.nextJunction = true;
        speech.window = Math.max(0,(remaining-executionDistance)/Math.max(1,playbackSpeed));
      }
      if (stage === 'previous') {
        speech.prefix = ['pass-straight','next-junction'];
        speech.prepareLane = true;
        speech.window = Math.max(0,(remaining-executionDistance)/Math.max(1,playbackSpeed));
        speech.then = [];
        speech.lane = '';
        speech.road = turn.roadName || '';
      }
      return speech;
    }
    const speech = audio ? makePlan(audio.startsWith('now-'),stage) : null;
    if (speech?.sequence && chooseClips(speech,voicePack).includes(speech.sequence[0])) {
      announced.set(detail.tightTurn,progress);
      executed.add(detail.tightTurn);
      // An interrupted second action still needs its own cue after the turn.
      speech.onSequenceInterrupted = () => {
        executed.delete(detail.tightTurn);
        announced.delete(detail.tightTurn);
      };
    }
    if (speech && !speech.now) {
      const clips = chooseClips(speech,voicePack);
      const pair = clips.indexOf('after-turn');
      // Only count a linked instruction when the actual clip list contains
      // the following maneuver. Truncated prompts must not mute a later turn.
      if (isDirection(detail.following) && (pair >= 0 || clips.some(id=>id.startsWith('then-')))) {
        announced.set(detail.following,progress);
      }
      if (pair >= 0 && clips.lastIndexOf('change-lane') > pair) {
        guidance.laneAlert = turn.direction+'后，下个路口'+detail.paired.direction+'，请提前安全变道';
      }
      if (clips.includes('change-lane')) {
        if (pair < 0 || clips.indexOf('change-lane') < pair) laneWarned.add(turn);
        if (pair >= 0 && clips.lastIndexOf('change-lane') > pair) laneWarned.add(detail.paired);
      }
    }
    const now = remaining <= executionDistance;
    // 'ahead' without a distance is misleading if the decision is far away.
    const replayStage = !now && beforeCrossing && canPrepare && remaining >= crossingWindow ? 'previous'
      : !now && remaining > previewDistance+80 ? 'advance' : undefined;
    const replay = remaining > 1100 ? null : {name:now ? 'now-'+type : type,plan:speech || makePlan(now,replayStage)};
    return {
      ...guidance, speech:speech || undefined, replay,
      text:`前方约${Math.round(turn.distance-progress)}米${instruction} ${turn.roadName || ''}`.trim(), audio,
    };
  };
}

function routeDetails(route, progress = 0) {
  const current = createTripProgress(route,route.distanceMeters)(progress).currentRoad;
  const cue = createRouteCues(route, route.distanceMeters, 350)(progress,0,0,0,1,1,current);
  const {maneuver, junctionMeters, branches, laneText, signalMeters} = cue;
  return {maneuver, junctionMeters, branches, laneText, signalMeters, ahead:cue.ahead};
}

function createSimulation(route) {
  const replay = createRouteReplay(route.coordinates);
  if (!replay) throw Error('路线数据不完整，请重新规划');
  const cueAt = createRouteCues(route, replay.length);
  const tripAt = createTripProgress(route, replay.length);
  return (elapsedMs, rate = simulationRate, playbackRate = rate, voiceRate = 1) => {
    const distance = Math.min(replay.length, elapsedMs / 1000 * simulationSpeedMetersPerSecond * rate);
    const position = replay.pointAt(distance);
    const trip = tripAt(distance);
    const cue = distance >= replay.length
      ? {text:destinationNotice(route), audio:'arrived', arrived:true}
      : cueAt(distance, simulationSpeedMetersPerSecond, 0, 0, playbackRate, voiceRate, trip.currentRoad);
    return {position, bearing:replay.viewBearingAt(distance), ...trip, ...cue};
  };
}

const { createDeparture } = require('./departure');
function createNavigation(route, {confirmDeparture=false, live=false} = {}) {
  const departure=confirmDeparture ? createDeparture(meters,planningHeading) : null;
  const points = route.coordinates, lengths = [0];
  const replay = createRouteReplay(points);
  for (let i=1;i<points.length;i++) lengths.push(lengths[i-1]+meters(points[i-1],points[i]));
  const observe = live ? require('./road-weights').observeTravel(route,lengths) : null;
  let progress=0, lastTime=0, matchedAt=0, unmatchedAt=null, offRoute=false, requestedReroute=false, arrived=false;
  const length = lengths[lengths.length - 1];
  const cueAt = createRouteCues(route, length);
  const tripAt = createTripProgress(route, length);
  return (fix, voiceRate = 1) => {
    const now=Date.now(), time=fix.timestamp || now;
    if (arrived || time<=lastTime || !usableFix(fix, now)) return null;
    const elapsed=matchedAt ? (time-matchedAt)/1000 : Infinity;
    lastTime=time;
    const pending = departure && !matchedAt;
    const motion = pending && departure.observe({...fix,timestamp:time},now);
    const waiting = text => ({
      text, waitingForMatch:true, awaitingDeparture:true,
      startGap:Math.round(meters(fix,points[0])),
    });
    if (pending && !motion) return waiting(fix.accuracy>20 || now-time>3000
      ? '等待更准确的定位' : '等待车辆起步');
    const heading = planningHeading(motion || fix);
    const tolerance = pending ? Math.min(10,Math.max(5,fix.accuracy))
      : Math.min(45,Math.max(12,fix.accuracy*1.5));
    let best=null, oppositeNearby=false;
    for(let i=1;i<points.length;i++) {
      const a=points[i-1], b=points[i], scale=111195*Math.cos(fix.latitude*Math.PI/180);
      const x=(b.longitude-a.longitude)*scale,y=(b.latitude-a.latitude)*111195;
      if (!x && !y) continue;
      const t=Math.max(0,Math.min(1,((fix.longitude-a.longitude)*scale*x+(fix.latitude-a.latitude)*111195*y)/(x*x+y*y||1)));
      const distance=lengths[i-1]+t*(lengths[i]-lengths[i-1]);
      // Do not jump to a distant return leg when starting near a crossing.
      if (pending && distance>300) continue;
      if (elapsed < 45 && (distance<progress-30 || distance>progress+Math.max(45,elapsed*45+fix.accuracy*2))) continue;
      const gap=meters(fix,{longitude:a.longitude+t*(b.longitude-a.longitude),latitude:a.latitude+t*(b.latitude-a.latitude)});
      const direction = Math.atan2(x, y) * 180 / Math.PI;
      const difference = heading === undefined ? 0 : Math.abs((direction - heading + 540) % 360 - 180);
      // A reliable moving fix in the opposite direction cannot match a forward-only route segment.
      if (pending && difference>50) continue;
      if (gap <= tolerance && difference >= 120) {
        oppositeNearby = true;
        continue;
      }
      const score = gap + difference / 12;
      if (gap <= tolerance && (!best || score < best.score)) {
        best = {score, distance, index:i-1, gap, difference:heading === undefined ? undefined : difference};
      }
    }
    if (observe) observe(pending || offRoute || best?.distance < progress ? null : best, fix, time, now);
    if (!best && pending) {
      return {...waiting('正在确认出发道路'),reroute:departure.checkMismatch(motion),departureFix:motion};
    }
    if (!best) {
      unmatchedAt ??= time;
      if (time - unmatchedAt < 3000) return oppositeNearby
        ? {text:"正在确认反向行驶", bearing:heading, waitingForMatch:true}
        : null;
      const reroute = !!matchedAt && !requestedReroute && fix.accuracy <= 30;
      const cue = {text:'已偏离规划路线', audio:offRoute ? undefined : 'offroute', offRoute:true, reroute};
      offRoute = true;
      if (reroute) requestedReroute = true;
      return cue;
    }
    const speed = motion ? motion.speed : Number.isFinite(fix.speed) && fix.speed >= 0 ? fix.speed
      : elapsed >= 0.5 && elapsed <= 6 ? Math.min(45, Math.max(0, best.distance - progress)) / elapsed : 0;
    unmatchedAt=null; offRoute=false; requestedReroute=false; matchedAt=time;
    progress=elapsed < 45 ? Math.max(progress,best.distance) : best.distance;
    const end = points[points.length - 1];
    if (fix.accuracy<=20 && length-best.distance<=12 && meters(fix,end)<=Math.min(15,Math.max(8,fix.accuracy*1.25))) {
      arrived=true;
      return {...tripAt(length), position:end, bearing:replay?.viewBearingAt(length), text:destinationNotice(route),audio:'arrived',arrived:true};
    }
    const trip = tripAt(progress);
    return {...cueAt(progress, speed, Math.max(0, now - time) / 1000, fix.accuracy, 1, voiceRate,trip.currentRoad), ...trip,
      position:replay?.pointAt(progress), bearing:replay?.viewBearingAt(progress)};
  };
}
module.exports={createNavigation, createSimulation, previewTurns, routeDetails, usableFix, withMotion, planningHeading, meters, maxFixAge};
