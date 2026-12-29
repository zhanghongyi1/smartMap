import test from 'node:test';
import assert from 'node:assert/strict';
import {createJunctionIndex} from './shared/utils/junctions.js';
import {createSession} from './shared/ios.js';
import {simulationSpeedMetersPerSecond} from './shared/engine/route-planner.js';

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
  return {route:{coordinates},...path,guidanceSteps:index.steps(path)};
}
function replay(route) {
  const go = createSession(JSON.stringify(route),false);
  return metres=>JSON.parse(go(metres*1000/simulationSpeedMetersPerSecond,1,1));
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
  const prompts=frames.filter(c=>c.prompt);
  assert.ok(prompts.some(c=>c.maneuver.meters>=450 && c.prompt.includes('靠左，走12A号出口，往清河方向')));
  assert.equal(prompts.at(-1).prompt,'靠左，走12A号出口');
  assert.ok(frames.every(c=>!c.replay.includes('八达岭')));
  const plain=fixture([0,200,400,700],[highway,{...link,ref:'G6'},city],[fork(200)]);
  assert.equal(plain.guidanceSteps[0].instruction,'靠右，驶出高速');
  assert.equal(plain.guidanceSteps[0].exitNumber,undefined);
});

test('live fixes and simulated driving share entrance, lanes, merge, replay and signs',t=>{
  const lanes=[{directions:['直行'],selected:false},{directions:['右转'],selected:true}];
  const route=fixture([0,400,490,900],[city,{...link,destination:'昌平'},highway],
    [fork(400,'right',{lanes})]);
  const simulate=replay(route);
  const update=createSession(JSON.stringify(route),true,false);
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const prompts=[];
  for(let d=0;d<=520;d+=10) {
    time+=1000;
    const live=JSON.parse(update({...point(d),speed:10,heading:0,accuracy:3,timestamp:time},1,1));
    const sim=simulate(d);
    if (d===400 || d===490) continue;
    assert.equal(live.maneuver?.instruction,sim.maneuver?.instruction);
    if (d===250) {
      assert.equal(live.maneuver.instruction,'靠右，上高速');
      assert.equal(live.ahead.road,'京藏高速 · 昌平方向');
      assert.deepEqual(live.lanes,lanes);
      assert.match(live.replay,/靠右，上高速/);
    }
    if (d===420) assert.equal(live.maneuver.instruction,'汇入主路');
    if (live.prompt) prompts.push(live.prompt);
  }
  assert.match(prompts.join(' '),/靠右，上高速.*汇入主路/);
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
  const prompts=frames.map(f=>f.prompt || '').join(' ');
  assert.match(prompts,/进入环岛，第3个出口驶出/);
  assert.doesNotMatch(prompts,/掉头|随后.{0,6}进入环岛/);
  assert.ok(frames.slice(81).every(f=>f.maneuver.instruction==='驶出环岛' &&
    f.maneuver.direction==='驶出环岛' && !f.replay.includes('进入环岛')));
  assert.match(prompts,/驶出环岛/);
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
  const drive=createSession(JSON.stringify(route),true,false);
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const fix=(m,age=0)=>{
    time+=1000;
    return JSON.parse(drive({...point(m),speed:28,heading:0,accuracy:5,timestamp:time-age},1,1));
  };
  const stale=fix(800,4000);
  assert.equal(stale.prompt,undefined);
  assert.equal(stale.replay,'正在确认路口位置');
  const frames=Array.from({length:33},(_,i)=>fix(800+i*28));
  const prompts=frames.filter(f=>f.prompt);
  const advance=prompts.filter(c=>c.maneuver.meters>=500);
  assert.equal(advance.length,1);
  assert.match(advance[0].prompt,/靠右，走9A号出口/);
  assert.equal(prompts.at(-1).prompt,'靠右，走9A号出口');
});
