import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync, existsSync, readdirSync, statSync} from 'node:fs';
const require = createRequire(import.meta.url);
const {createSimulation,createNavigation} = require('./miniprogram/utils/navigation');
const {actions,chooseClips} = require('./miniprogram/utils/spoken-guidance');
const {seconds,roads} = require('./miniprogram/guide-voice/index');
const route = {
  coordinates:[{longitude:116,latitude:40},{longitude:116,latitude:40.01}],
  turns:[{distance:200,direction:'左转',roadName:'育知路'},{distance:280,direction:'右转'}],
  junctions:[{distance:200,lanes:[{directions:['左转'],selected:true},{directions:['直行']}]}],
  trafficSignals:[200],
};
const pack = {seconds:{'at-500':1.2,'at-200':1.3,'do-left':0.6,'do-right':0.6,signal:1.1,'road-0':1.2,
  'lane-1':1.8,'then-80':1.1,'do-side-road':1.2,'second-signal':1.8},roads:{'育知路':'road-0'}};
const clips = ['at-200','signal','do-left','road-0','lane-1','then-80','do-right'];
const frame = r => createSimulation(r)(0,1);
test('live and simulated prompts pair signal, road, lane and the next turn with the same maneuver',()=>{
  const live=createNavigation(route)({...route.coordinates[0],accuracy:5,speed:11,timestamp:Date.now()});
  for(const cue of [live,frame(route)]) {
    const actual=chooseClips(cue.speech,pack);
    // An earlier final cue shortens the optional detail window at 50 km/h.
    assert.deepEqual(actual,cue===live ? clips : clips.slice(0,5));
    assert.equal(cue.maneuver.road,'育知路');
    assert.deepEqual(cue.then,{direction:'右转',meters:80});
  }
});
test('an earlier light is not the turning point, and a second light needs evidence',()=>{
  const earlier={distance:130,branches:[{direction:'直行',selected:true}]};
  const r={...route,turns:[{...route.turns[0],distance:500}],trafficSignals:[130,500],
    junctions:[earlier,{...route.junctions[0],distance:500}]};
  const atStart=route=>createNavigation(route)({...route.coordinates[0],accuracy:5,speed:8});
  assert.equal(atStart(r).audio,undefined);
  const result=chooseClips(atStart(r).replay.plan,pack);
  assert(result.includes('second-signal'));
  assert(!result.includes('lane-1'));
  for (const cue of [atStart({...r,junctions:[]}),atStart({...r,trafficSignals:[130]})]) {
    assert(!cue.replay.plan.prefix.includes('signal'));
    assert(!cue.replay.plan.prefix.includes('second-signal'));
  }
});
test('do not skip through-forks or stay-on-side-road steps to announce a future turn',()=>{
  for(const [junction,audio] of [[{fork:'分岔直行'},'through'],[{connection:{direction:'保持在辅路'}},'stay-side']]) {
    const cue=frame({...route,junctions:[{distance:100,...junction}]});
    assert.equal(cue.audio,audio);
    assert.equal(cue.speech.primary[0],'do-'+audio);
  }
});
test('late, missing, uncertain and complex instructions degrade without a stranded connector',()=>{
  const plan=frame(route).speech;
  assert.deepEqual(chooseClips({...plan,budget:0.5},pack),['do-left']);
  assert.deepEqual(chooseClips(plan,{seconds:{},roads:{}}),[]);
  const partial=chooseClips(plan,{seconds:{...pack.seconds,'do-right':0},roads:{}});
  assert(!partial.includes('then-80') && !partial.includes('road-0'));
  assert.equal(frame({...route,junctions:[{distance:280,lanes:route.junctions[0].lanes}]}).lanes.length,0);
  const merged=frame({...route,turns:[{...route.turns[0],roadTransition:'辅路'}]});
  assert.deepEqual(merged.speech.primary,['do-left','do-side-road']);
  assert.equal(merged.speech.road,'');
  const stale=createNavigation(route)({...route.coordinates[0],accuracy:5,speed:20,timestamp:Date.now()-11000});
  assert.equal(stale.audio,undefined);
});
test('speed limits detail, leaves the immediate action and never repeats a preview while stopped',()=>{
  const sim=createSimulation(route);
  const fast=sim(0,1,15,0.8);
  assert.deepEqual(chooseClips(fast.speech,pack),['do-left']);
  assert.equal(sim(0,1,15,0.8).audio,undefined);
  assert.equal(sim(200*72+10,1,1).maneuver.direction,'右转');
});
test('player cancels stale callbacks after mute, stops on reroute and falls back once on failure', t=>{
  const voice=require('./miniprogram/pages/map/navigation/voice');
  let ended,error;
  const played=[];
  const audio={stop(){},play(){played.push(this.src);},onError(fn){error=fn;},
    onEnded(fn){ended=fn;},offEnded(fn){if(fn===ended)ended=null;}};
  global.wx={createInnerAudioContext(){return audio;},setStorageSync(){}};
  const manifest=require('./miniprogram/guide-voice/index');
  const old={...manifest};
  Object.assign(manifest,pack);
  t.after(()=>{Object.assign(manifest,old);delete global.wx;});
  const page={...voice,data:{},setData(p,done){Object.assign(this.data,p);done?.();}};
  page.initializeVoice();
  const plan=createNavigation(route)({...route.coordinates[0],accuracy:5,speed:8}).speech;
  page.speak('left',plan);
  for(let i=0;i<clips.length;i++)ended();
  assert.deepEqual(played,clips.map(key=>'/guide-voice/'+key+'.m4a'));
  page.speak('left',plan);
  const oldEnd=ended;
  page.speak('reroute');
  oldEnd();
  assert.equal(played.at(-1),'/audio/reroute.m4a');
  page.speak('left',plan);
  error();
  assert.equal(played.at(-1),'/audio/left.m4a');
  page.speak('left',plan);
  const muted=ended;
  page.toggleVoice();
  const count=played.length;
  muted();
  assert.equal(played.length,count);
});
test('built catalog contains decodable-length action, distance, lane and road records',()=>{
  const dir=new URL('./miniprogram/guide-voice/',import.meta.url);
  if(!Object.keys(seconds).length){
    assert.equal(readdirSync(dir).length,1);
    return;
  }
  const bytes=readdirSync(dir).reduce((n,f)=>n+statSync(new URL(f,dir)).size,0);
  assert(bytes<=830000);
  for(const id of [...Object.values(actions).map(t=>'do-'+t),...Object.values(roads),
    'at-200','then-80','lane-1','signal','second-signal']) assert(seconds[id]>0,id);
  for(const [id,secs] of Object.entries(seconds)){
    const file=new URL(id+'.m4a',dir);
    assert(existsSync(file) && secs>=0.18);
    assert.equal(readFileSync(file).toString('ascii',4,8),'ftyp');
  }
});

test('live and simulated driving prepare each switch early and repeat once near the entry',t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const point=d=>({longitude:116,latitude:40+d/111195});
  const path={coordinates:[point(0),point(1600)],turns:[
    {distance:450,direction:'驶入辅路',roadTransition:'辅路'},
    {distance:1150,direction:'汇入主路',roadTransition:'主路'}]};
  const live=createNavigation(path), simulation=createSimulation(path);
  for(const read of [d=>live({...point(d),timestamp:now,speed:10,accuracy:5}),d=>simulation(d*72,1,1)]) {
    const records=[];
    for(let d=0;d<1500;d+=10) {
      now+=1000;
      const {speech}=read(d);
      if(!speech)continue;
      for(const clip of chooseClips(speech,{seconds,roads})){
        if(/do-(main|side)-road/.test(clip)) records.push([clip,speech.stage,speech.at-d]);
      }
    }
    assert.deepEqual(records.map(([key,stage])=>[key,stage]),[
      ['do-side-road','prepare'],['do-side-road','now'],['do-main-road','prepare'],['do-main-road','now']]);
    for(const [,stage,meters] of records)assert.ok(stage==='prepare'?meters>220&&meters<265:meters>=40&&meters<75,String(meters));
  }
});
