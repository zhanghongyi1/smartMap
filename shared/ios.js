// Map the same cue sequence as the mini program to native Mandarin speech.
const {createNavigation, createSimulation} = require('./utils/navigation');
const {chooseClips, actions} = require('./utils/spoken-guidance');
const pack = require('./guide-voice/index');
const {weightSnapshot} = require('./utils/road-weights');
// Use the shared timing and linked-turn decisions, but speak arbitrary road names
// with AVSpeechSynthesizer, independent of the mini program's recorded vocabulary.
const commands = {};
for (const [name,id] of Object.entries(actions)) commands['do-'+id] ??= name;
commands['do-main-road']='汇入主路';

function distanceText(meters) {
  return meters >= 1000 ? Math.round(meters/100)/10+'公里' : Math.max(5,Math.round(meters/5)*5)+'米';
}

// The router knows the inbound count at more junctions than it has turn markings
// for. Preserve that distinction and never borrow lanes from beyond a maneuver.
function prepareLaneGuidance(route) {
  const medians = route.turns.filter(t=>Number.isFinite(t.medianEnd));
  const approaches = (route.junctions || []).filter(j=>
    (j.lanes?.length || (Number.isInteger(j.laneCount) && j.laneCount>0 && j.laneCount<=10)) &&
    !medians.some(t=>j.distance>t.distance && j.distance<=t.medianEnd+1))
    .sort((a,b)=>a.distance-b.distance);
  return (cue,fix)=>{
    if (!Number.isFinite(cue.progress) || cue.arrived || cue.offRoute || cue.reroute || cue.waitingForMatch ||
        (fix && (fix.accuracy>30 || Math.abs(Date.now()-fix.timestamp)>3000))) {
      cue.laneAlert = '';
      return;
    }
    if (!cue.lanes?.length) {
      const junction = approaches.find(j=>j.distance>=cue.progress+5 &&
        (!cue.junctionMeters || Math.ceil(j.distance-cue.progress)===cue.junctionMeters));
      if (!junction || junction.distance>(cue.turnAt ?? Infinity)+0.01) return;
      const meters = Math.ceil(junction.distance-cue.progress);
      // A live preview includes an accuracy margin and can precede the
      // 250 m display window. Use only the exact turn already selected for speech.
      const margin = fix ? Math.min(25, fix.accuracy) : 0;
      if (meters>250 && !(fix && meters<=250+margin && (cue.laneAlert || cue.replay?.plan?.lane) &&
          Math.abs(junction.distance-cue.turnAt)<0.01)) return;
      if (junction.lanes?.length) {
        if (medians.some(t=>Math.abs(t.distance-junction.distance)<=1)) return;
        cue.lanes = junction.lanes;
      } else {
        cue.laneCount = junction.laneCount;
        if (junction.laneCount===1 && Math.abs(junction.distance-cue.turnAt)<0.01) cue.laneAlert = '';
      }
      cue.junctionMeters = meters;
    }
    // Native speech can name multiple numbered lanes, including middle lanes
    // without a corresponding prerecorded clip.
    if (!cue.lanes?.length || cue.lanes.length>10 || cue.junctionMeters<5) return;
    const numbers = cue.lanes.flatMap((lane,i)=>lane.selected &&
      lane.directions.some(d=>d && d!=='方向未知') ? [i+1] : []);
    const selected = cue.branches?.find(branch=>branch.selected);
    if (selected && ['左转','右转','掉头'].includes(cue.maneuver?.direction) &&
        selected.direction!==cue.maneuver.direction) return;
    if (numbers.length && numbers.length<cue.lanes.length) {
      cue.laneAdvice = '走左起第'+numbers.join('、')+'车道';
    }
  };
}

function withRoad(action, name) {
  if (action.endsWith('保持在辅路')) {
    return name.endsWith('辅路') ? action.replace(/辅路$/,name) : action;
  }
  if (action.endsWith('分岔直行')) return action;
  if (/[左右]转$/.test(action)) return action+'进'+name;
  return action+'，进入'+name;
}

// Project only the session's private copy onto the shared maneuver timeline.
// Keep its lane choices, traffic lights, timing, GPS matching and route unchanged.
function prepareGuidance(route) {
  const steps = route.guidanceSteps || [];
  if (!steps.length) return;
  const circles = steps.filter(s=>s.until);
  const inside = d => circles.some(s=>d>s.distance+0.01 && d<s.until-0.01);
  route.turns = route.turns.filter(t=>!inside(t.distance));
  const junctions = (route.junctions || []).filter(j=>!inside(j.distance));
  const byDistance = new Map();
  const early = new Set();
  const supplemental = new Set();
  // The shared audio pack has one timing profile for both roundabout actions.
  const timingCommand = s => s.kind==='circleExit' ? '进入环岛' : s.command;
  for (const s of steps) {
    const junction = junctions.find(j=>Math.abs(j.distance-s.distance)<0.01);
    const entry = junction || {branches:[]};
    entry.distance = s.distance;
    entry.connection = {direction:timingCommand(s),roadName:s.road || s.toward};
    if (!junction) junctions.push(entry);
    byDistance.set(s.distance,s);
  }
  route.junctions = junctions;
  return (cue,fix) => {
    if (!cue.maneuver) return;
    const info = byDistance.get(cue.turnAt);
    if (info && timingCommand(info)===cue.maneuver.direction) {
      cue.step = info;
      cue.maneuver = {...cue.maneuver,direction:info.command,instruction:info.instruction,road:info.road};
      if (info.kind==='circleExit') {
        cue.branches = cue.branches.map(b=>b.selected ? {...b,direction:info.command} : b);
      }
      cue.ahead.road = [info.road,info.toward && info.toward+'方向'].filter(Boolean).join(' · ');
      if (cue.text.startsWith('前方约')) {
        cue.text = '前方约'+cue.maneuver.meters+'米，'+info.instruction;
      }
      // At highway speed a single GPS update can skip the shared 1 km
      // window. Use its replay plan once, leaving the final cues untouched.
      if (fix && ['exit','entrance','fork','ramp','up','down'].includes(info.kind)) {
        const plan=cue.replay?.plan;
        if (cue.speech?.stage==='far' || cue.speech?.stage==='advance') {
          if (supplemental.has(info)) cue.speech=undefined;
          early.add(info);
        } else if (!cue.speech && !early.has(info) && plan?.stage==='advance' &&
                   fix.accuracy<=30 && fix.speed>=25 && cue.maneuver.meters<=1000 &&
                   cue.maneuver.meters>=fix.speed*24 && plan.budget>=6) {
          early.add(info);
          supplemental.add(info);
          cue.speech=plan;
        }
      }
    }
    if (info?.kind==='circleEnter') {
      cue.ahead.after = '';
      return;
    }
    // The card can show a follow-up beyond the shorter spoken-pair window.
    if (!cue.ahead.after && !cue.then) return;
    const next = steps.find(s=>s.distance>cue.turnAt);
    if (!next) return;
    const gap = Math.round(next.distance-cue.turnAt);
    if (cue.then?.direction===timingCommand(next) && cue.then.meters===gap) cue.nextStep=next;
    if (cue.ahead.after.startsWith('随后约'+distanceText(gap)+timingCommand(next))) {
      cue.ahead.after = '随后约'+distanceText(gap)+'，'+next.instruction;
    }
  };
}

function instruction(cue, plan, warning=cue.laneAlert) {
  if (!plan || !cue.maneuver) return;
  const selected = chooseClips(plan,pack);
  if (plan.now) warning = '';
  if (!selected.length && plan.stage==='previous' && !warning) return;
  const {meters, instruction:action} = cue.maneuver;
  const includesAction = warning?.includes('下个路口');
  const linkedWarning = warning?.startsWith(action+'后，');
  const parts = [];
  if (plan.stage==='previous') {
    if (includesAction) parts.push(warning);
    else parts.push('本路口直行','下个路口'+action);
  } else {
    const distance = selected.find(id=>id.startsWith('at-'));
    const prefix = distance ? '前方'+distanceText(Number(distance.slice(3)))
      : !plan.now && meters>0 ? '前方'+distanceText(meters) : '';
    const landmark = selected.includes('second-signal') ? '第二个红绿灯'
      : selected.includes('signal') ? '红绿灯处' : selected.includes('next-junction') && !prefix ? '下个路口' : '';
    if (prefix) parts.push(prefix+(includesAction && landmark==='红绿灯处' ? '有红绿灯' : ''));
    parts.push(includesAction ? warning : landmark+action);
  }
  const primary = parts.length-1;
  const pair = selected.findIndex(id=>id==='after-turn'||id.startsWith('then-'));
  if (warning && !includesAction) parts.push(warning);
  const sameJunction = cue.junctionMeters===meters;
  if (cue.laneAdvice && !linkedWarning && !plan.now && plan.stage!=='previous' &&
      (selected.includes(plan.lane) || (sameJunction && !cue.ahead?.crossing && meters>60 && plan.budget>=7))) {
    parts.push(cue.laneAdvice);
  }
  const sayPair = !linkedWarning && pair>=0 && commands[selected[pair+1]] && cue.step?.kind!=='circleEnter';
  if (sayPair) {
    const next = selected[pair]==='after-turn' ? '随后' : '随后'+selected[pair].slice(5)+'米';
    parts.push(next+(cue.nextStep?.instruction || commands[selected[pair+1]]));
  }
  // Reserve time for all mandatory actions, including a second turn that
  // the shared engine has already marked as announced.
  const seconds = Math.min(plan.budget-0.4,(plan.window ?? Infinity)-0.25);
  function addRoad(index, name, step) {
    if (plan.now || !name) return;
    const detail = step ? parts[index]+'，往'+name+'方向'
      : includesAction && index===primary ? parts[index]+'，进入'+name : withRoad(parts[index],name);
    if (parts.join('，').length + detail.length - parts[index].length <= seconds*4*plan.voiceRate) {
      parts[index] = detail;
    }
  }
  const road = cue.step ? cue.step.toward || cue.step.road : (plan.road || plan.namedTarget || '').trim();
  if (!linkedWarning && road!==cue.ahead?.current) addRoad(primary,road,cue.step);
  const thenRoad = cue.nextStep?.toward || plan.thenRoad?.trim();
  if ((sayPair || linkedWarning) && thenRoad!==road) addRoad(parts.length-1,thenRoad,cue.nextStep);
  // A fork or a main/side-road switch can leave very little time to prepare
  // for the next turn. Read the card's confirmed follow-up once in the
  // preparation window, leaving the final instruction short.
  const followingTurn = /^随后约(\d+)米，?[左右]转/.exec(cue.ahead?.after || '');
  if (plan.stage === 'prepare' && !plan.now && !linkedWarning && !sayPair && !cue.then &&
      (cue.step?.kind === 'fork' || /驶入辅路|汇入主路/.test(action)) &&
      followingTurn && Number(followingTurn[1]) <= 300 &&
      parts.join('，').length + 1 + cue.ahead.after.length <= seconds*4*plan.voiceRate) {
    parts.push(cue.ahead.after);
  }
  return parts.join('，');
}

function replayText(cue) {
  const plan = cue.replay?.plan;
  if (plan) return instruction(cue,plan) || cue.text;
  const turn = cue.maneuver;
  if (turn && turn.meters>1100 && !cue.waitingForMatch && cue.text!=='正在确认路口位置') {
    if (cue.step) return '前方'+distanceText(turn.meters)+'，'+turn.instruction+
      (cue.ahead.road ? '，'+cue.ahead.road : '');
    const action = turn.road && turn.road!==cue.ahead?.current && !/[主辅]路/.test(turn.instruction)
      ? withRoad(turn.instruction,turn.road) : turn.instruction;
    return '前方'+distanceText(turn.meters)+'，'+action;
  }
  return cue.text;
}

// Optional speech for quiet stretches. Keep it separate from the maneuver
// schedule so it can be muted or dropped without consuming a turn or replay.
function createRoadReminders(route, live) {
  const straight = (route.junctions || []).filter(j => !j.connection && !j.fork &&
    j.branches?.some(b => b.selected && b.direction === '直行'));
  let lastTime, lastDistance, nextTurn, passedTurn;
  let announcedAdvance, announcedCrossing, approachingEnd = false;
  return (cue, input, rate, voiceRate, prompt) => {
    const {progress, maneuver, turnAt, remaining, ahead} = cue;
    if (!Number.isFinite(progress) || !ahead || cue.arrived || cue.offRoute || cue.reroute ||
        cue.waitingForMatch || cue.awaitingDeparture || (live &&
          (input.accuracy > 30 || Math.abs(Date.now()-input.timestamp) > 3000))) return;
    const now = (live ? input.timestamp : input)/1000;
    if (nextTurn !== undefined && nextTurn !== turnAt && progress >= nextTurn) passedTurn = nextTurn;
    nextTurn = turnAt;
    const record = text => {
      lastTime = now;
      lastDistance = progress;
      return text;
    };
    // The native start announcement and the normal turn cues always win.
    if (lastTime === undefined || prompt || rate > 1) return record();
    const quiet = now-lastTime, moved = progress-lastDistance;
    if (quiet < 9 || moved < 65 || cue.laneAlert || cue.text === '正在确认路口位置') return;
    const speed = live ? Math.max(8, input.speed || moved/quiet) : 50/3.6;
    const lead = speed*7/voiceRate;
    if (!maneuver && !approachingEnd && remaining <= 220 && remaining > Math.max(55,lead)) {
      approachingEnd = true;
      return record('距驾车终点约'+distanceText(remaining)+'，请留意目的地入口');
    }
    const meters = maneuver?.meters ?? remaining;
    // Left/right turns and main/side road switches have no 500 m voice cue.
    // Other maneuvers already have 1 km and 500 m previews in navigation.js.
    const early = maneuver && ['左转','右转','驶入辅路','汇入主路'].includes(maneuver.direction);
    if (early && announcedAdvance !== turnAt && meters <= 500 &&
        meters > Math.max(400, Math.max(250,speed*15)+lead+25)) {
      // The last straight junction may trigger "本路口直行，下个路口转弯"
      // well before the usual 250 m preview. Reserve that slot as well.
      if (['左转','右转'].includes(maneuver.direction) && straight.some(j =>
          j.distance >= progress-22 && j.distance < turnAt-22 &&
          j.distance-progress <= Math.max(70,speed*8)+lead)) return;
      announcedAdvance = turnAt;
      const action = maneuver.road && maneuver.road !== ahead.current && !/[主辅]路/.test(maneuver.instruction)
        ? withRoad(maneuver.instruction,maneuver.road) : maneuver.instruction;
      return record('前方约'+distanceText(meters)+'，'+action);
    }
    const nextPreview = !maneuver ? 220 : early ? 500 : meters > 1000 ? 1000 : 500;
    if (meters < nextPreview + lead + 45 || cue.step?.kind === 'circleExit') return;
    // Only the selected straight branch qualifies. A signal or a nearby
    // intersection by itself does not establish which way the driver goes.
    const cross = ahead.crossing;
    if (cross && quiet >= 22 && cross.meters >= lead && cross.meters <= Math.max(160,lead+35)) {
      const at = progress+cross.meters;
      if (announcedCrossing === undefined || at-announcedCrossing > 25) {
        announcedCrossing = at;
        return record('前方约'+distanceText(cross.meters)+'，在'+cross.name+'直行');
      }
    }
    const afterTurn = progress-passedTurn;
    if (afterTurn >= 60 && afterTurn <= 180 && ahead.current) {
      passedTurn = undefined;
      return record('沿'+ahead.current+'继续行驶');
    }
    if (quiet >= 38 && moved >= 320) {
      const road = ahead.current ? '沿'+ahead.current+'继续行驶' : '沿当前道路继续行驶';
      return record(road+'，'+(maneuver && meters <= 1600 ? '约'+distanceText(meters)+'后'+maneuver.instruction
        : '距驾车终点约'+distanceText(remaining)));
    }
  };
}

function createSession(json, live, confirmDeparture=true) {
  const route = JSON.parse(json);
  route.coordinates = route.route.coordinates;
  const enrich = prepareGuidance(route);
  const prepareLanes = prepareLaneGuidance(route);
  const step = live ? createNavigation(route, {confirmDeparture,live:true}) : createSimulation(route);
  const roadReminder = createRoadReminders(route,live);
  const warned = new Set();
  let interrupt;
  return (input, rate, voiceRate) => {
    if (input === 'interrupt') { interrupt?.(); interrupt = null; return; }
    // Swift integrates playback speed, keeping elapsed time continuous when switching rates.
    const cue = live ? step(input,voiceRate) : step(input,1,rate,voiceRate);
    if (!cue) return null;
    enrich?.(cue,live ? input : null);
    prepareLanes(cue,live ? input : null);
    // Merge the yellow text into the existing preview. A linked turn can
    // consume the next preview, so cover that case without repeating every fix.
    const warning = !warned.has(cue.turnAt) ? cue.laneAlert : '';
    const plan = cue.replay?.plan;
    let prompt = cue.audio === 'arrived' || cue.audio === 'offroute' ? cue.text : instruction(cue,cue.speech,warning);
    if (warning && !prompt && plan && !plan.now && plan.stage==='prepare' &&
        (!plan.prepareLane || plan.window<=5) && plan.window>=2) {
      const detail = '前方'+distanceText(cue.maneuver.meters)+cue.maneuver.instruction+'，'+warning;
      prompt = warning === '请提前安全变道' && detail.length <= (plan.window-.25)*4*plan.voiceRate
        ? detail : warning;
    }
    if (warning && prompt?.includes(warning)) warned.add(cue.turnAt);
    if (prompt) interrupt = cue.speech?.onSequenceInterrupted;
    const reminder = roadReminder(cue,input,rate,voiceRate,prompt);
    const replay = prompt || replayText(cue);
    const {text,position,bearing,progress,remainingSeconds,maneuver,turnAt,ahead,laneAlert,laneCount,
      awaitingDeparture,waitingForMatch,offRoute,reroute,departureFix,arrived,lanes,junctionMeters,signalMeters,branches} = cue;
    return JSON.stringify({text,position,bearing,progress,remainingSeconds,maneuver,turnAt,ahead,laneAlert,laneCount,
      awaitingDeparture,waitingForMatch,offRoute,reroute,departureFix,arrived,prompt,reminder,replay,lanes,junctionMeters,signalMeters,branches});
  };
}
module.exports = {createSession, weights:()=>JSON.stringify(weightSnapshot(Date.now(),true))};
