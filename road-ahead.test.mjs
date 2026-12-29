import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createSimulation,createNavigation,routeDetails}=require('./miniprogram/utils/navigation');
const voice=require('./miniprogram/pages/map/navigation/voice');
const {chooseClips}=require('./miniprogram/utils/spoken-guidance');
const pack=require('./miniprogram/guide-voice/index');
const point=m=>({longitude:116,latitude:40+m/111195});
const route={coordinates:[0,200,500,580,1200].map(point),distanceMeters:1200,
  roadNames:['','同成街','同成街','育知路','育知西路'],
  turns:[{distance:500,direction:'右转'},{distance:580,direction:'左转'}],
  trafficSignals:[200,500],
  junctions:[{distance:200,name:'同成街与龙域路交叉口',branches:[{direction:'直行',selected:true}]},
    {distance:500,name:'同成街与育知路交叉口',lanes:[{directions:['直行']},{directions:['右转'],selected:true}]}]};
const at=m=>createSimulation(route)(m*72,1);
test('long-range replay is manual and the preparation and final turn each play once',()=>{
  const sim=createSimulation(route);
  const first=sim(0,1);
  assert.equal(first.audio,undefined);
  assert.equal(first.replay.plan.stage,'advance');
  assert.equal(first.ahead.crossing.name,'同成街与龙域路交叉口');
  assert.deepEqual(first.replay.plan.prefix,['at-500','second-signal']);
  assert.equal(first.ahead.road,'进入育知路');
  assert.equal(first.ahead.after,'随后约80米左转进入育知西路');
  assert.equal(sim(0,1).audio,undefined);
  assert.equal(sim(185*72,1).audio,undefined);
  const second=sim(250*72,1);
  assert.equal(second.speech.stage,'prepare');
  assert.deepEqual(chooseClips(second.speech,pack),['at-250','signal','do-right',pack.roads['育知路'],'change-lane','lane-2','then-80','do-left']);
  assert.deepEqual(chooseClips({...second.speech,window:20},pack).slice(-2),['do-left',pack.roads['育知西路']]);
  assert.equal(second.ahead.crossing,null);
  assert.deepEqual(at(300).replay.plan.prefix,['at-200','signal']);
  assert.equal(sim(320*72,1).audio,undefined);
  assert.deepEqual(chooseClips(sim(420*72,1).speech,pack),['at-80','do-right']);
  assert.equal(sim(460*72,1).audio,undefined);
  assert.equal(sim(510*72,1).maneuver.direction,'左转');
  assert.equal(sim(590*72,1).ahead.current,'育知西路');
});
test('live, preview and simulation share current, crossing and following roads',()=>{
  const live=createNavigation(route)({...point(0),timestamp:Date.now(),speed:12,accuracy:6});
  assert.deepEqual(live.ahead,routeDetails(route).ahead);
  assert.deepEqual(live.ahead,at(0).ahead);
  assert.equal(at(230).ahead.crossing,null);
  assert.equal(at(620).maneuver,null);
  assert.match(at(620).text,/距驾车终点/);
  assert.equal(createSimulation(route)(0,1,15).speech.stage,'prepare');
  assert.equal(createSimulation(route)(100*72,1,15).speech.now,true);
});
test('a short unnamed connector may resolve a road but may not borrow a name beyond the following turn',()=>{
  const r={...route,coordinates:[0,500,525,600].map(point),roadNames:['','东街','','路网新路']};
  const first=createSimulation(r)(0,1);
  assert.equal(first.maneuver.road,'路网新路');
  assert.equal(first.audio,undefined);
  assert.equal(first.replay.plan.road,'路网新路');
  assert.deepEqual(chooseClips(first.replay.plan,pack),['at-500','second-signal','do-right']);
  assert.equal(createSimulation({...r,turns:[route.turns[0],{distance:525,direction:'左转'}]})(0,1).maneuver.road,'');
  assert.equal(createSimulation({...r,coordinates:[0,500,570,600].map(point)})(0,1).maneuver.road,'');
});
test('one kilometer and 500 m turns stay visible and replayable without automatic repetition',t=>{
  global.wx={request(){assert.fail('speech must stay offline')}};
  t.after(()=>delete global.wx);
  const r={coordinates:[0,1300,1600].map(point),roadNames:['','同成街','育知西路'],
    turns:[{distance:1300,direction:'左转',roadName:'育知西路'}]};
  const drive=createSimulation(r);
  assert.equal(drive(0,1).replay,null);
  const heard=[];
  for (const m of [300,300,310,800,800,1050,1100,1260,1260]) {
    const cue=drive(m*72,1);
    if (m===300 || m===800) {
      assert.equal(cue.audio,undefined);
      assert.equal(cue.maneuver.meters,1300-m);
      assert.equal(chooseClips(cue.replay.plan,pack)[0],m===300?'at-1000':'at-500');
    }
    if (cue.audio) heard.push(chooseClips(cue.speech,pack)[0]);
  }
  assert.deepEqual(heard,['at-250','do-left']);
});
test('replay uses the latest distance and stops on pause, mute, reroute and arrival',()=>{
  const heard=[];
  const page={...voice,data:{mode:'simulation',simulationRunning:true,navigating:true,
    voice:true,voiceRate:1,guidance:{}},speak(name,p){heard.push(chooseClips(p,pack)[0])}};
  page.latestPrompt=at(0).replay;
  page.repeatGuidance();
  page.latestPrompt=at(300).replay;
  page.repeatGuidance();
  for(const key of ['simulationRunning','voice','replanning','arrived','offRoute']){
    page.data[key]=!page.data[key];
    page.repeatGuidance();
    page.data[key]=!page.data[key];
  }
  assert.deepEqual(heard,['at-500','at-200']);
});
