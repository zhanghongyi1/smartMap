import {createRequire} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {createNavigation,createSimulation}=require('./miniprogram/utils/navigation');
const {chooseClips}=require('./miniprogram/utils/spoken-guidance');
const bank=require('./miniprogram/guide-voice');
const point=m=>({latitude:40+m/111195,longitude:116});
const straight=distance=>({distance,branches:[{direction:'直行',selected:true},{direction:'右转'}]});
const route=(direction,other={})=>({coordinates:[point(0),point(1200)],turns:[{distance:520,direction}],
  junctions:[straight(300)],...other});
const clips=cue=>chooseClips(cue.speech,bank);
for(const [dir,id] of [['左转','left'],['右转','right']]){
  test('previous straight crossing, repeat protection and early final cue '+dir, t=>{
    let time=100000;
    t.mock.method(Date,'now',()=>time);
    const r=route(dir),nav=createNavigation(r),sim=createSimulation(r);
    const live=m=>{time+=6000;return nav({...point(m),accuracy:5,speed:10,timestamp:time})};
    for(const at of [live,m=>sim(m*72,1)]) {
      const early=at(230);
      assert.deepEqual(clips(early),['pass-straight','next-junction','do-'+id,'change-lane']);
      assert(early.laneAlert.includes('下个路口'+dir));
      assert.deepEqual(clips(at(230)),[]);
      assert.deepEqual(clips(at(255)),[]);
      assert(!clips(at(320)).includes('change-lane'));
      const final=at(at===live ? 460 : 440);
      assert.equal(final.audio,'now-'+id);
      assert.deepEqual(clips(final),[at===live?'at-60':'at-80','do-'+id]);
      assert.equal(at(515).audio,undefined);
    }
  });
}
test('GPS skipping the lead window can still give one warning at the crossing exit',()=>{
  const drive=createSimulation(route('右转'));
  const first=drive(303*72,1);
  assert.deepEqual(clips(first),['at-200','next-junction','do-right','change-lane']);
  assert.equal(drive(309*72,1).audio,undefined);
});
test('only the last confirmed crossing may give a straight instruction',()=>{
  for(const extra of [{junctions:[straight(300),straight(435)]},{trafficSignals:[396]},
    {junctions:[{distance:300,branches:[{direction:'直行'}]}]}]){
    const cue=createSimulation(route('左转',extra))(230*72,1);
    assert(!clips(cue).includes('pass-straight'));
    assert(!clips(cue).includes('next-junction'));
  }
  const single=route('右转',{junctions:[straight(300),{distance:520,lanes:[{directions:['右转'],selected:true}]}]});
  assert(!clips(createSimulation(single)(230*72,1)).includes('change-lane'));
  for(const fix of [{accuracy:40},{timestamp:Date.now()-5500}]){
    const cue=createNavigation(route('右转'))({...point(230),accuracy:5,speed:10,...fix});
    assert(!clips(cue).includes('pass-straight'));
    assert(!clips(cue).includes('change-lane'));
  }
});
test('consecutive turns announce the current action first and warn once for the following turn',()=>{
  const drive=createSimulation(route('左转',{turns:[{distance:200,direction:'左转'},{distance:350,direction:'右转'}],junctions:[]}));
  const first=clips(drive(0,1));
  assert.deepEqual(first.slice(-4),['do-left','after-turn','do-right','change-lane']);
  assert.equal(first.filter(c=>c==='change-lane').length,1);
  assert(!clips(drive(205*72,1)).includes('change-lane'));
});
test('never play an isolated turn if a straight-crossing phrase is incomplete or too late',()=>{
  const plan=createSimulation(route('右转'))(230*72,1).speech;
  assert.deepEqual(chooseClips({...plan,window:1},bank),[]);
  for (const id of ['pass-straight','next-junction','change-lane']){
    assert.deepEqual(chooseClips(plan,{...bank,seconds:{...bank.seconds,[id]:0}}),[]);
  }
});
test('live page subscribes to position events and plays the complete instruction, simulation does not subscribe', async t=>{
  let page,listener,ended;
  const played=[];
  global.Page=p=>page=p;
  global.wx={createInnerAudioContext:()=>({onError(){},onEnded(fn){ended=fn},offEnded(){ended=null},stop(){},
    play(){played.push(this.src.split('/').pop().replace('.m4a',''))}}),
    requirePrivacyAuthorize:o=>o.success(),authorize:o=>o.success(),getSetting:o=>o.success({authSetting:{}}),
    onLocationChange:fn=>{listener=fn},offLocationChange:()=>{listener=null},
    startLocationUpdate:o=>{assert.equal(o.type,'gcj02');o.success()},stopLocationUpdate(){}};
  require('./miniprogram/pages/map/index');
  t.after(()=>{page.stop();delete global.Page;delete global.wx});
  page.setData=(patch,done)=>{Object.assign(page.data,patch);done?.()};
  page.onLoad();
  page.routeMarkers=[];
  page.activeRoute=route('右转',{turns:[{direction:'右转',distance:290}],junctions:[straight(70)]});
  const finish=()=>{for(let i=0;i<15 && ended;i++)ended();assert(!ended)};
  const expected=['pass-straight','next-junction','do-right','change-lane'];
  await page.navigationAction();
  assert.equal(page.data.mode,'live');
  listener({...point(0),accuracy:5,speed:10,timestamp:Date.now()-1500});
  assert.deepEqual(played,['start']);
  listener({...point(15),accuracy:5,speed:10,timestamp:Date.now()});
  finish();
  assert.deepEqual(played,['start',...expected]);
  assert.match(page.data.guidance.laneAlert,/下个路口右转/);
  page.stop();
  played.length=0;
  page.startSimulation();
  assert.equal(page.data.mode,'simulation');
  assert.equal(listener,null);
  finish();
  assert.deepEqual(played,expected);
});
