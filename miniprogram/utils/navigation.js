const { createRouteReplay, simulationSpeedMetersPerSecond } = require('../engine/route-planner');

const turnAudio = {'左转':'left', '右转':'right', '掉头':'uturn'};
const simulationRate = 4;

function createRouteCues(route, length) {
  const turns = route.turns.map(turn => ({...turn}));
  for (const junction of route.junctions ?? []) {
    const direction = junction.connection?.direction || junction.fork;
    if (!direction && !junction.lanes?.length) continue;
    const nearby = turns.find(turn => Math.abs(turn.distance - junction.distance) < 25);
    if (nearby) {
      nearby.guidance = direction;
      nearby.lanes = junction.lanes;
    } else {
      turns.push({
        distance:junction.distance,
        direction:direction || junction.branches.find(branch => branch.selected)?.direction || '直行',
        roadName:junction.connection?.roadName,
        lanes:junction.lanes,
      });
    }
  }
  turns.sort((a, b) => a.distance - b.distance);
  const spoken = new Set();
  return progress => {
    const turn = turns.find(item => item.distance > progress && item.distance - progress < 100);
    if (!turn) return {text:`沿路线行驶，剩余约${Math.round(Math.max(0, length - progress))}米`};

    const audio = spoken.has(turn.distance) ? undefined : turnAudio[turn.direction];
    spoken.add(turn.distance);
    const laneText = turn.lanes?.map((lane, index) =>
      `${index + 1}.${lane.directions.join('/') || '方向未知'}${lane.selected ? '（推荐）' : ''}`).join(' · ');
    return {
      text:`前方约${Math.round(turn.distance-progress)}米${turn.guidance || turn.direction} ${turn.roadName || ''}`.trim(),
      audio, laneText,
    };
  };
}

function createSimulation(route) {
  const replay = createRouteReplay(route.coordinates);
  if (!replay) throw Error('路线数据不完整，请重新规划');
  const cueAt = createRouteCues(route, replay.length);
  return elapsedMs => {
    const distance = Math.min(replay.length, elapsedMs / 1000 * simulationSpeedMetersPerSecond * simulationRate);
    const position = replay.pointAt(distance);
    const cue = distance >= replay.length
      ? {text:'已到达路线终点', audio:'arrived', arrived:true}
      : cueAt(distance);
    return {position, ...cue};
  };
}

const meters = (a, b) => Math.hypot((a.latitude-b.latitude)*111195,
  (a.longitude-b.longitude)*111195*Math.cos(a.latitude*Math.PI/180));
function createNavigation(route) {
  const points = route.coordinates, lengths = [0];
  for (let i=1;i<points.length;i++) lengths.push(lengths[i-1]+meters(points[i-1],points[i]));
  let progress=0, lastTime=0, misses=0, arrived=false;
  const cueAt = createRouteCues(route, lengths[lengths.length - 1]);
  return fix => {
    const now=Date.now(), time=fix.timestamp || now;
    if (arrived || time<=lastTime || now-time>15000 || time>now+5000 || !(fix.accuracy>0 && fix.accuracy<=50)) return null;
    const elapsed=lastTime ? (time-lastTime)/1000 : Infinity;
    lastTime=time;
    let best=null;
    for(let i=1;i<points.length;i++) {
      const a=points[i-1], b=points[i], scale=111195*Math.cos(fix.latitude*Math.PI/180);
      const x=(b.longitude-a.longitude)*scale,y=(b.latitude-a.latitude)*111195;
      const t=Math.max(0,Math.min(1,((fix.longitude-a.longitude)*scale*x+(fix.latitude-a.latitude)*111195*y)/(x*x+y*y||1)));
      const distance=lengths[i-1]+t*(lengths[i]-lengths[i-1]);
      if (distance<progress-30 || distance>progress+Math.max(60,elapsed*45)) continue;
      const gap=meters(fix,{longitude:a.longitude+t*(b.longitude-a.longitude),latitude:a.latitude+t*(b.latitude-a.latitude)});
      if (!best || gap<best.gap) best={gap,distance};
    }
    if (!best || best.gap>Math.min(50,Math.max(25,fix.accuracy*1.5))) {
      misses++; return misses===2 ? {text:'已偏离路线，请重新规划',audio:'offroute'} : null;
    }
    misses=0; progress=Math.max(progress,best.distance);
    if (fix.accuracy<=25 && lengths[lengths.length-1]-progress<22 && meters(fix,points[points.length-1])<25) {
      arrived=true; return {text:'已到达路线终点，请核对目的地入口',audio:'arrived',arrived:true};
    }
    return cueAt(progress);
  };
}
module.exports={createNavigation, createSimulation};
