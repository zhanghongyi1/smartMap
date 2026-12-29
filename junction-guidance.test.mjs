import test from 'node:test';
import assert from 'node:assert/strict';
import {createJunctionIndex} from './miniprogram/utils/junctions.js';
import {createNavigation,createSimulation,previewTurns,routeDetails} from './miniprogram/utils/navigation.js';
import {chooseClips} from './miniprogram/utils/spoken-guidance.js';
import pack from './miniprogram/guide-voice/index.js';
const spoken = frame => chooseClips(frame.speech, pack);
import {simulationSpeedMetersPerSecond} from './miniprogram/engine/route-planner.js';

const point = m => ({latitude:40+m/111195,longitude:116});
const fork = (distance,forkSide='right',extra={}) => ({
  distance,forkSide,hasForwardBranch:true,
  branches:[{direction:'直行',selected:false},{direction:'直行',selected:true}],...extra,
});
const city = {highway:'primary',name:'学院路'};
const highway = {highway:'motorway',name:'京藏高速',ref:'G6'};
const link = {highway:'motorway_link',oneway:'yes'};
const bridge = {highway:'trunk',name:'中环高架路',bridge:'viaduct'};
function fixture(distances,roads,junctions=[],turns=[],extra=[]) {
  const index = createJunctionIndex();
  index.collect([...extra,...roads.map((tags,i)=>({type:'way',id:i+1,tags,nodes:[i,i+1]}))]);
  const coordinates=distances.map(point);
  const path = {coordinates,junctions,turns,trafficSignals:[],
    directedEdges:roads.map((_,i)=>[i+1,i,i+1].join(':')),
    roadNames:['',...roads.map(r=>r.name || '')]};
  return {distanceMeters:distances[distances.length-1],...path,guidanceSteps:index.steps(path)};
}
function replay(route) {
  const go = createSimulation(route);
  return metres=>go(metres*1000/simulationSpeedMetersPerSecond,1,1);
}

test('highway exit uses its own identifier and sign, not a route number or opposite sign',()=>{
  const route=fixture([0,1200,1400,2000],[highway,{...link,'destination:forward':'清河;西三旗',
    'destination:backward':'八达岭'},city],[fork(1200,'left')],[],
    [{type:'node',id:1,tags:{highway:'motorway_junction',ref:'12A'}}]);
  const [exit]=route.guidanceSteps;
  assert.equal(exit.instruction,'靠左，走12A号出口');
  assert.equal(exit.toward,'清河');
  const drive=replay(route);
  const frames=Array.from({length:120},(_,i)=>drive(i*10));
  assert.equal(frames[0].maneuver.instruction,exit.instruction);
  assert.equal(frames[0].ahead.road,'学院路 · 清河方向');
  const prompts=frames.filter(c=>c.speech);
  assert.ok(prompts.some(c=>c.maneuver.meters>=450 && spoken(c).includes('do-keep-left')));
  assert.equal(prompts.at(-1).maneuver.instruction,exit.instruction);
  assert.ok(frames.every(c=>!c.ahead.road.includes('八达岭')));
  assert.deepEqual(routeDetails(route).maneuver,frames[0].maneuver);
  assert.equal(previewTurns(route)[0].step.instruction,exit.instruction);
  assert.equal(route.junctions[0].connection,undefined);
  const plain=fixture([0,200,400,700],[highway,{...link,ref:'G6'},city],[fork(200)]);
  assert.equal(plain.guidanceSteps[0].instruction,'靠右，驶出高速');
  assert.equal(plain.guidanceSteps[0].exitNumber,undefined);
});

test('live fixes and simulated driving share entrance, lanes, merge, replay and signs',t=>{
  const lanes=[{directions:['直行'],selected:false},{directions:['右转'],selected:true}];
  const route=fixture([0,400,490,900],[city,{...link,destination:'昌平'},highway],
    [fork(400,'right',{lanes})]);
  const simulate=replay(route);
  const update=createNavigation(route);
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const prompts=[];
  for(let d=0;d<=520;d+=10) {
    time+=1000;
    const live=update({...point(d),speed:10,heading:0,accuracy:3,timestamp:time});
    const sim=simulate(d);
    if (d===400 || d===490) continue;
    assert.equal(live.maneuver?.instruction,sim.maneuver?.instruction);
    if (d===250) {
      assert.equal(live.maneuver.instruction,'靠右，上高速');
      assert.equal(live.ahead.road,'京藏高速 · 昌平方向');
      assert.deepEqual(live.lanes,lanes);
      assert.ok(chooseClips(live.replay.plan,pack).includes('do-keep-right'));
    }
    if (d===420) assert.equal(live.maneuver.instruction,'汇入主路');
    if (live.speech) prompts.push(...spoken(live));
  }
  assert.match(prompts.join(' '),/do-keep-right.*do-main-road/);
});

test('stop at a second decision on a ramp and announce the chosen middle branch',()=>{
  const route=fixture([0,400,480,700,1200],[city,link,{...link,destination:'北五环'},highway],
    [fork(400),fork(480,'middle')]);
  assert.deepEqual(route.guidanceSteps.map(s=>s.instruction),['靠右，驶入匝道','走中间分岔','汇入主路']);
  assert.equal(route.guidanceSteps[0].road,'');
  const sim=replay(route);
  assert.match(sim(190).ahead.after,/走中间分岔/);
  assert.equal(sim(430).ahead.road,'北五环方向');
});

test('a numbered exit at a second fork is not announced as the first exit',()=>{
  const route=fixture([0,400,480,700,1200],[highway,link,
    {...link,'junction:ref':'3B',destination:'东五环方向'},city],[fork(400),fork(480,'left')]);
  const [first,second]=route.guidanceSteps;
  assert.equal(first.instruction,'靠右，走出口匝道');
  assert.equal(first.toward,'');
  assert.equal(second.instruction,'靠左，走3B号出口');
  assert.equal(second.toward,'东五环');
  const sim=replay(route);
  assert.equal(sim(280).ahead.after,'随后约80米，靠左，走3B号出口');
  assert.equal(sim(410).maneuver.instruction,second.instruction);
});

test('elevated transitions require a route connection; ordinary bridges and layer changes stay silent',()=>{
  const route=fixture([0,300,500,1500,1800,2000],[city,link,bridge,link,city],[fork(300),fork(1500,'left')]);
  assert.deepEqual(route.guidanceSteps.map(s=>s.instruction),['靠右，上高架','汇入主路','靠左，下高架']);
  const flyover=fixture([0,200,350,600],[city,{...city,bridge:'yes',layer:'1'},city]);
  assert.deepEqual(flyover.guidanceSteps,[]);
  assert.deepEqual(fixture([0,200,400],[city,bridge]).guidanceSteps,[]);
  const elevatedFork=fixture([0,200,400],[city,bridge],[fork(200,'left')]);
  assert.equal(elevatedFork.guidanceSteps[0].instruction,'靠左，上高架');
});

test('roundabout counts usable exits, suppresses internal bends and never says enter twice',()=>{
  const ring={highway:'secondary',junction:'roundabout'};
  const route=fixture([0,400,430,460,500,800],[city,ring,ring,ring,{...city,name:'北路'}],
    [fork(430),fork(460),fork(500)],[{distance:430,direction:'掉头',roadName:''}]);
  assert.equal(route.guidanceSteps[0].roundaboutExit,3);
  const drive=replay(route);
  const frames=Array.from({length:100},(_,i)=>drive(i*5));
  const prompts=frames.flatMap(spoken);
  assert.ok(prompts.includes('do-roundabout'));
  assert.ok(!prompts.includes('do-uturn'));
  assert.equal(frames[0].maneuver.instruction,'进入环岛，第3个出口驶出');
  assert.equal(frames[0].ahead.after,'');
  assert.ok(frames.slice(81).every(f=>f.maneuver.instruction==='驶出环岛' &&
    f.maneuver.direction==='驶出环岛' && !chooseClips(f.replay.plan,pack).includes('do-roundabout')));
  assert.ok(prompts.includes('do-roundabout-exit'));
  const ambiguous=fixture([0,300,350,400,600],[city,ring,ring,city],
    [fork(350,'middle',{branches:[{selected:true},{selected:false},{selected:false}]}),fork(400)]);
  assert.equal(ambiguous.guidanceSteps[0].instruction,'进入环岛');
});

test('a confirmed compound turn into a frontage road takes priority over the ramp label',()=>{
  const route=fixture([0,300,430,600],[highway,link,{...city,name:'京藏高速辅路'}],[fork(300)],
    [{distance:300,direction:'右转',roadTransition:'辅路',roadName:'京藏高速辅路'}]);
  assert.equal(replay(route)(100).maneuver.instruction,'右转，驶入辅路');
});

test('at highway speed stale GPS never triggers an exit and current fixes give advance notice',t=>{
  const route=fixture([0,1700,2100,2700],[highway,{...link,'junction:ref':'9A'},city],[fork(1700)]);
  const drive=createNavigation(route);
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const fix=(m,age=0)=>{
    time+=1000;
    return drive({...point(m),speed:28,heading:0,accuracy:5,timestamp:time-age});
  };
  const stale=fix(800,4000);
  assert.equal(stale.speech,undefined);
  assert.equal(stale.text,'正在确认路口位置');
  const frames=Array.from({length:33},(_,i)=>fix(800+i*28));
  const prompts=frames.filter(f=>f.speech);
  const advance=prompts.filter(c=>c.maneuver.meters>=500);
  assert.equal(advance.length,1);
  assert.match(advance[0].maneuver.instruction,/靠右，走9A号出口/);
  assert.equal(prompts.at(-1).maneuver.instruction,'靠右，走9A号出口');
});

test('lane cards use measured lane counts without guessing direction or highlighting unknown arrows', async()=>{
  const {default:guidance} = await import('./miniprogram/pages/map/navigation/guidance.js');
  const page = {...guidance,data:{mode:'simulation'},followNavigationPosition:()=>({}),navigationMarkerPatch:()=>({}),
    setData(update){Object.assign(this.data,update)}};
  const show = fields => {
    guidance.updateNavigation.call(page,{},fields);
    return page.data.guidance;
  };
  const current = show({currentLaneCount:3});
  assert.equal(current.caption,'当前路段 · 同向 3 条车道');
  assert.equal(current.lanes.length,3);
  assert.ok(current.lanes.every(l=>!l.selected));
  assert.equal(show({junctionMeters:90,laneCount:2}).caption,'同向 2 条车道 · 转向未标注');
  const marked = show({junctionMeters:90,laneCount:2,lanes:[
    {directions:[],selected:true},{directions:['右转'],selected:true}]});
  assert.equal(marked.recommended,'2');
  assert.deepEqual(marked.lanes[1].arrows,['turn-right']);
  assert.deepEqual(show({currentLaneCount:11}).lanes,[]);
  assert.deepEqual(show({offRoute:true,currentLaneCount:3}).lanes,[]);
});
