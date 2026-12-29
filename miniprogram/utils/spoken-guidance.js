// The audio player and the navigation card must describe the same decision.
const actions = {
  左转:'left', 右转:'right', 掉头:'uturn', 调头:'uturn', 偏左转:'keep-left', 偏右转:'keep-right',
  靠左:'keep-left', 靠右:'keep-right', 走左侧分岔:'fork-left', 走右侧分岔:'fork-right',
  走中间分岔:'fork-middle', 分岔直行:'through', 保持在辅路:'stay-side',
  走右转专用道:'right-lane', 进入环岛:'roundabout', 驶出环岛:'roundabout-exit', 驶入匝道:'ramp', 匝道:'ramp',
  驶入主路:'main-road', 汇入主路:'main-road', 驶入辅路:'side-road', 汇入辅路:'side-road',
};
const distances = [30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000];
function roundedDistance(meters) {
  const nearest = distances.reduce((a,b) => Math.abs(a-meters) <= Math.abs(b-meters) ? a : b);
  return Math.abs(meters-nearest) <= Math.max(6, meters*0.2) ? nearest : null;
}

function laneCode(lanes) {
  const indices = lanes.flatMap((lane,i) => lane.selected ? [i+1] : []);
  if (!indices.length || indices.length === lanes.length || indices[indices.length - 1] > 8) return '';
  if (indices.length === 1) return 'lane-' + indices[0];
  if (indices.length !== 2 || indices[1] !== indices[0]+1) return '';
  if (indices[0] === 1) return 'two-left';
  if (indices[1] === lanes.length) return 'two-right';
  return '';
}

function instructionFor(turn) {
  if (turn.step) return turn.step.instruction;
  const action = turn.roadTransition === '主路' ? '汇入主路' :
    turn.roadTransition === '辅路' ? '驶入辅路' : '';
  return action && actions[action] !== actions[turn.direction] ? turn.direction + '，' + action
    : action || turn.direction;
}

function describeTurn(turn, following, junctions, signals) {
  const at = turn.distance;
  const near = junctions.filter(j => Math.abs(j.distance-at) <= 22)
    .sort((a,b) => Math.abs(a.distance-at)-Math.abs(b.distance-at));
  const junction = near[0];
  const lanes = junction?.lanes || [];
  const conflict = junction?.branches?.find(b => b.selected)?.direction;
  const lane = (!conflict || !['左转','右转','掉头'].includes(turn.direction) || conflict === turn.direction)
    ? laneCode(lanes) : '';
  const signal = signals.some(d => Math.abs(d-at) <= 15);
  const gap = following ? following.distance - at : Infinity;
  const then = turn.step?.kind !== 'circleEnter' && gap >= 25 && gap <= 120 && actions[following.direction] && !following.roadTransition
    ? {direction:following.direction, meters:Math.round(gap)} : null;
  const mismatch = conflict && ['左转','右转','掉头'].includes(turn.direction) && conflict !== turn.direction;
  const junctionName = !mismatch && junction?.name && Math.abs(junction.distance-at) <= 12 ? junction.name : '';
  return {at, lane, signal, then, following, junctionName, singleLane:lanes.length === 1};
}

// Clip IDs are generated locally. No road name or position is sent to a speech service.
function speechFor(turn, details, progress, remaining, speed, voiceRate, now, signals, junctions) {
  const type = actions[turn.direction];
  const budget = Math.max(0, remaining / Math.max(1, speed));
  const meters = roundedDistance(remaining);
  const before = d => d > progress + 4 && d < details.at - 22;
  const lights = signals.filter(before);
  const crossings = junctions.filter(j => before(j.distance));
  const intervening = lights.length || crossings.length;
  // Require distinct signalized intersections and a confirmed straight branch.
  const passLight = details.signal && lights.length === 1 && crossings.length === 1
    && lights[0] - progress >= 40 && details.at - lights[0] >= 65
    && Math.abs(crossings[0].distance-lights[0]) <= 12
    && crossings[0].branches?.some(b => b.selected && b.direction === '直行');
  const action = 'do-' + type;
  const transition = turn.roadTransition === '主路' ? 'main-road' : turn.roadTransition === '辅路' ? 'side-road' : '';
  // A numbered exit is printed on the card. The offline recordings describe
  // the selected side and ramp, without speaking a guessed name or number.
  const flank = {left:'do-keep-left', right:'do-keep-right', middle:'do-fork-middle'}[turn.step?.side];
  const primary = type === 'ramp' && flank ? [flank,action] : [action];
  if (transition && transition !== type) primary.push('do-' + transition);
  const prefix = [meters ? 'at-' + meters : 'ahead'];
  if (passLight) prefix.push('second-signal');
  if (details.signal && !intervening && remaining >= 45) prefix.push('signal');
  const lane = !now && !intervening && remaining > 60 && budget >= 7 ? details.lane : '';
  let then = [];
  if (details.then) {
    const gap = roundedDistance(details.then.meters);
    if (gap && !now) then = ['then-' + gap, 'do-' + actions[details.then.direction]];
  }
  return {
    at:details.at, now, budget, voiceRate, primary,
    prefix:now && (type === 'left' || type === 'right') ? (remaining < 45 ? [] : prefix.slice(0,1))
      : now && remaining < 85 ? [] : prefix,
    road:!now && !transition && !['stay-side','right-lane','ramp','through'].includes(type) ? turn.roadName || '' : '',
    lane, then, thenRoad:then.length ? details.following?.roadName || '' : '',
  };
}

// Keep the maneuver even when a fast simulation or late fix leaves little time.
// Optional groups are indivisible so a dangling “随后” can never start another instruction.
function chooseClips(plan, pack) {
  if (!plan) return [];
  const cost = ids => ids.reduce((s,id) => s + (pack.seconds[id] || Infinity) + 0.12, 0);
  const limit = Math.max(0, plan.budget - 0.4) * plan.voiceRate;
  const clips = [plan.primary[0]];
  if (!pack.seconds[clips[0]]) return [];
  const fits = more => cost(clips) + cost(more) <= limit;
  if (fits(plan.primary.slice(1))) clips.push(...plan.primary.slice(1));
  if (plan.stage === 'previous') {
    const group = [...plan.prefix,clips[0],'change-lane'];
    const available = Math.min(limit,(plan.window-0.25)*plan.voiceRate);
    if (cost(group) > available) return [];
    const target = pack.roads[plan.road];
    if (target && cost([...group,target]) <= available) group.splice(3,0,target);
    return group;
  }
  if (plan.sequence && fits(plan.sequence)) {
    clips.push(...plan.sequence);
    if (fits(plan.prefix)) clips.unshift(...plan.prefix);
    return clips;
  }
  if (fits(plan.prefix)) clips.unshift(...plan.prefix);
  else if (plan.prefix.length && fits([plan.prefix[0]])) clips.unshift(plan.prefix[0]);
  else if (!plan.now && fits(['ahead'])) clips.unshift('ahead');
  // Keep the main command, then only add groups that finish before the near-turn reminder.
  const fitsDetail = ids => fits(ids) && (plan.window === undefined ||
    cost(clips) + cost(ids) <= Math.max(0,plan.window - 0.25)*plan.voiceRate);
  const name = plan.road || plan.namedTarget;
  const road = name && pack.roads[name];
  // Reserve the lane reminder before optional road names and the second maneuver.
  // Never let a late reminder run into the immediate turn command.
  const tail = [];
  if (plan.prepareLane && !plan.now && pack.seconds['change-lane']) {
    const reminder = 'change-lane';
    const junction = plan.nextJunction && pack.seconds['next-junction'] &&
      !plan.prefix.includes('signal') && !plan.prefix.includes('second-signal');
    if (junction && fitsDetail(['next-junction',reminder])) {
      clips.splice(clips.indexOf(plan.primary[0]),0,'next-junction');
    }
    if (fitsDetail([reminder])) tail.push(reminder);
  }
  if (plan.lane && fitsDetail([...tail,plan.lane])) tail.push(plan.lane);
  const pair = ['after-turn',plan.paired];
  if (plan.paired && plan.pairedLane && fitsDetail([...tail.filter(id=>id!=='change-lane'),...pair,'change-lane'])) {
    // Say "after turning" before the second action. Never tell the driver to
    // change lanes twice in one utterance or to change in the intersection.
    if (tail[0] === 'change-lane') tail.shift();
    tail.push(...pair,'change-lane');
  } else if (plan.paired && fitsDetail([...tail,...pair])) tail.push(...pair);
  if (road && fitsDetail([road,...tail])) clips.push(road);
  if (tail.includes('after-turn')) {
    const target = pack.roads[plan.thenRoad];
    if (target && target !== road && fitsDetail([...tail,target])) tail.splice(tail.indexOf('after-turn')+2,0,target);
  } else if (plan.then.length && fitsDetail([...tail,...plan.then])) {
    tail.push(...plan.then);
    const nextRoad = plan.thenRoad && pack.roads[plan.thenRoad];
    if (nextRoad && nextRoad !== road && fitsDetail([...tail,nextRoad])) tail.push(nextRoad);
  }
  return clips.concat(tail);
}

module.exports = {instructionFor, actions, describeTurn, speechFor, chooseClips};
