import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import adapter from './shared/ios.js'; const {createSession,weights}=adapter;
import {createSimulation,withMotion,planningHeading} from './shared/utils/navigation.js';
import {matchesDeparture} from './shared/utils/matches-departure.js';
import {verifyCameras} from './shared/utils/route-validation.js';
import {parseComments} from './shared/utils/camera-comments.js';
import search from './shared/utils/place-search.js';

const point = meters => ({latitude:40+meters/111195,longitude:116});
const coordinates = [point(0),point(300),point(500)];
const route = {route:{coordinates},turns:[{direction:'右转',distance:300,roadName:'测试辅路',roadTransition:'辅路'}],
  roadNames:['','测试路','测试辅路'],roadClasses:['unknown','main','side'],trafficSignals:[300],
  junctions:[{distance:300,branches:[{selected:true,direction:'右转'}],
    lanes:[{directions:['直行'],selected:false},{directions:['右转'],selected:true}]}],
  segmentSeconds:[30,20],baseSegmentSeconds:[30,20],directedEdges:['A','B'],durationSeconds:50};
const json = JSON.stringify(route);
function driver(t) {
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const step = createSession(json,true);
  return (meters,overrides={},dt=1000) => {
    time+=dt;
    return JSON.parse(step({...point(meters),speed:10,heading:0,accuracy:3,timestamp:time,...overrides},1,1));
  };
}

test('live gate holds parked and walking fixes, then confirms travel and detects persistent departure',t=>{
  const update=driver(t);
  assert.ok(update(0,{speed:0}).awaitingDeparture);
  assert.ok(update(4,{speed:1}).awaitingDeparture);
  assert.ok(update(6).awaitingDeparture);
  const frame=update(16);
  assert.ok(Math.abs(frame.progress-16)<.01);
  assert.equal(frame.bearing,0);
  assert.equal(update(22,{},0),null);
  assert.ok(update(26,{heading:180}).waitingForMatch);
  const wrong=update(56,{heading:180},3000);
  assert.ok(wrong.reroute && wrong.offRoute);
  assert.equal(update(66,{heading:180}).reroute,false);
});

test('stationary start, reverse motion and parallel roads cannot be accepted as a valid departure',t=>{
  const update=driver(t);
  update(70,{heading:180});
  assert.equal(update(60,{heading:180}).reroute,false);
  const retry=update(30,{heading:180},3000);
  assert.ok(retry.awaitingDeparture && retry.reroute);
  assert.equal(retry.departureFix.heading,180);
  assert.equal(matchesDeparture(route.route, {...point(1),accuracy:3},180),false);
  assert.equal(matchesDeparture(route.route, {...point(1),longitude:116.0003,accuracy:3},0),false);
  assert.equal(matchesDeparture(route.route, {...point(1),accuracy:3},0),true);
});

test('rolling weights are live-only, directional and expire after ten minutes',t=>{
  const update=driver(t);
  for(let i=0;i<=19;i++) update(i*4,{speed:4});
  const snapshot=JSON.parse(weights());
  assert.ok(snapshot.A.factor>1 && !snapshot.B);
  const expired=Date.now()+600000; t.mock.method(Date,'now',()=>expired);
  assert.deepEqual(JSON.parse(weights()),{});
});

test('iOS adapter and smart-app agree at all simulation speeds, including transitions and arrival',()=>{
  for(const speed of [1,5,15]){
    const step=createSession(json,false);
    const reference=createSimulation({...route,coordinates});
    const spoken=[];
    for(let ms=0;ms<=37000;ms+=250){
      const cue=JSON.parse(step(ms,speed,1));
      const expected=reference(ms,1,speed,1);
      for(const key of ['progress','position','bearing','remainingSeconds','maneuver','ahead','lanes','arrived'])
        assert.deepEqual(cue[key],expected[key]);
      if(cue.prompt) spoken.push(cue.prompt);
    }
    assert.ok(spoken.some(s=>s.includes('右转')));
    if(speed===1) assert.ok(spoken.some(s=>s.includes('驶入辅路')));
    assert.match(spoken.at(-1),/到达/);
  }
  assert.deepEqual(JSON.parse(weights()),{});
});

test('infer heading only from sufficiently separated recent accurate fixes',()=>{
  const now=Date.now(), previous={...point(0),accuracy:4,timestamp:now-2000};
  const current={...point(18),accuracy:5,timestamp:now,speed:9};
  assert.equal(planningHeading(withMotion(current,previous)),0);
  assert.equal(planningHeading(withMotion({...current,...point(4)},previous)),undefined);
  assert.equal(planningHeading(withMotion(current,{...previous,timestamp:now-7000})),undefined);
});

test('reject empty or duplicate point sets, parse only public comment bodies',()=>{
  assert.throws(()=>verifyCameras([]));
  const camera={...point(0),id:'one',name:'路口'};
  assert.throws(()=>verifyCameras([camera,camera]));
  assert.deepEqual(parseComments('<p>2026-11-01 01:01:01</p><p>用户 2026-11-02 01:00:00</p><div>测试&amp;正文</div><script>ignore</script>文明发帖 和谐交流'),
    [{author:'用户',time:'2026-11-02 01:00:00',body:'测试&正文'}]);
  assert.throws(()=>parseComments('invalid response'));
});

test('local road and POI indexes work without a Tencent key',()=>{
  const read = name=>gunzipSync(readFileSync('shared/'+name+'.json.gz')).toString();
  search.install(read('roads'),read('places'));
  const options=JSON.parse(search.suggestions('龙跃苑四区'));
  assert.ok(options.some(p=>p.title.includes('门') && p.location.lat>40));
  assert.ok(JSON.parse(search.suggestions('同成街')).some(p=>p.title==='同成街'));
});

test('native iOS speaks uncatalogued roads, linked turns, lanes and both main/frontage switches',t=>{
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const path = JSON.stringify({route:{coordinates:[point(0),point(1600)]},turns:[
    {distance:320,direction:'右转',roadName:'紫槐东路'},
    {distance:400,direction:'左转',roadName:'云松北街'},
    {distance:850,direction:'驶入辅路',roadTransition:'辅路'},
    {distance:1250,direction:'汇入主路',roadTransition:'主路'}],
    trafficSignals:[320],junctions:[{distance:320,branches:[{selected:true,direction:'右转'}],
      lanes:[{directions:['直行']},{directions:['右转'],selected:true}]}]});
  for (const live of [true,false]) {
    const step = createSession(path,live);
    const spoken=[];
    // Include the first tick after the computed path length, which can slightly exceed 1600 m.
    for(let d=0;d<=1610;d+=10) {
      time+=1000;
      const frame=JSON.parse(step(live ? {...point(d),timestamp:time,heading:0,accuracy:4,speed:10} : d*72,1,0.92));
      if(!frame?.prompt) continue;
      assert.equal(frame.prompt,frame.replay);
      assert.doesNotMatch(frame.prompt,/undefined|null|，，|随后$|，$/);
      spoken.push(frame.prompt);
      if (frame.arrived) break;
    }
    assert.match(spoken[0],/250米.*红绿灯.*右转.*请提前安全变道.*第2车道.*80米.*左转/);
    assert.equal(spoken[0].match(/请提前安全变道/g).length,1);
    // At the lower driving speed both road names fit before the final reminder.
    if (live) assert.match(spoken[0],/紫槐东路.*云松北街/);
    assert.deepEqual(spoken.filter(s=>s.includes('辅路')),['前方250米，驶入辅路','驶入辅路']);
    assert.deepEqual(spoken.filter(s=>s.includes('主路')),['前方250米，汇入主路','汇入主路']);
    assert.match(spoken.at(-1),/已到达/);
  }
});

test('native iOS replay keeps a long-range road name and never truncates the immediate action',()=>{
  const turn = {distance:1500,direction:'右转',roadName:'测试未录制道路'};
  const step = createSession(JSON.stringify({route:{coordinates:[point(0),point(1700)]},turns:[turn]}),false);
  const far=JSON.parse(step(0,1,1));
  assert.match(far.replay,/1.5公里.*右转.*测试未录制道路/);
  assert.equal(far.prompt,undefined);
  const urgent=JSON.parse(step(1490*72,1,1));
  assert.equal(urgent.prompt,'右转');
});

test('frontage-road confirmation does not sound like a second exit',()=>{
  const step = createSession(JSON.stringify({route:{coordinates:[point(0),point(900)]},
    turns:[{distance:500,direction:'保持在辅路',roadName:'G6辅路'}]}),false);
  const spoken=JSON.parse(step(0,1,0.92)).prompt;
  assert.equal(spoken,'前方500米，保持在G6辅路');
});

test('live and simulated yellow warnings match replay and name every marked lane only once',t=>{
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const lanes=['左转','右转','右转','直行'].map(direction=>({
    directions:[direction],selected:direction==='右转'
  }));
  const base={route:{coordinates:[point(0),point(600)]},turns:[{distance:320,direction:'右转'}]};
  for(const live of [false,true]) for(const data of [{lanes},{laneCount:4},{}]) {
    const path={...base,junctions:[{distance:320,branches:[{direction:'右转',selected:true}],...data}]};
    const drive=createSession(JSON.stringify(path),live,false);
    const warnings=[];
    for(let d=0;d<=350;d+=10) {
      time+=1000;
      const frame=JSON.parse(drive(live?{...point(d),timestamp:time,speed:10,heading:0,accuracy:4}:d*72,1,1));
      if(frame.prompt?.includes('请提前安全变道')) {
        assert.ok(frame.laneAlert && frame.prompt.includes(frame.laneAlert));
        assert.equal(frame.prompt,frame.replay);
        warnings.push(frame);
      }
      if(d===110) {
        assert.ok(frame.replay.includes(frame.laneAlert));
        assert.equal(frame.laneCount,data.laneCount);
        assert.deepEqual(frame.lanes,data.lanes || []);
      }
      if(d>320) {
        assert.ok(!frame.laneAlert && !frame.laneCount && !frame.lanes?.length);
      }
    }
    assert.equal(warnings.length,1);
    if(data.lanes) {
      assert.deepEqual(warnings[0].lanes,lanes);
      assert.match(warnings[0].prompt,/左起第2、3车道/);
    } else {
      assert.doesNotMatch(warnings[0].prompt,/第.*车道/);
    }
  }
});

test('stale or imprecise positions cannot speak a lane number or a yellow warning',()=>{
  for(const [age,accuracy] of [[4000,3],[0,45]]) {
    const drive=createSession(JSON.stringify({...route,turns:[{distance:300,direction:'右转'}]}),true,false);
    const cue=JSON.parse(drive({...point(90),timestamp:Date.now()-age,accuracy,speed:10,heading:0},1,1));
    assert.ok(!cue.laneAlert);
    assert.doesNotMatch((cue.prompt || '')+cue.replay,/变道|第.*车道/);
  }
});

test('live and simulated road reminders fill quiet stretches without replacing a maneuver or replay',t=>{
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const path=JSON.stringify({
    route:{coordinates:[point(0),point(2300),point(3200)]},
    roadNames:['','长街','北街'],turns:[{distance:2300,direction:'右转',roadName:'北街'}],
    junctions:[{distance:550,name:'长街与东路交叉口',branches:[{direction:'直行',selected:true}]},
      {distance:1260,name:'未确认路口',branches:[{direction:'直行',selected:false}]}],
    trafficSignals:[550,1260],destinationGapMeters:125
  });
  for (const live of [true,false]) {
    const drive=createSession(path,live);
    const messages=[], reminders=[];
    let last=0;
    for (let d=0;d<=3210;d+=10) {
      time+=1000;
      const cue=JSON.parse(drive(live ? {...point(d),speed:10,accuracy:3,heading:0,timestamp:time} : d*72,1,.92));
      if (cue.reminder) {
        assert.ok(!cue.prompt && cue.progress-last >= 65);
        assert.ok(cue.replay && cue.reminder !== cue.replay);
        reminders.push(cue.reminder);
      }
      if (cue.prompt || cue.reminder) last=cue.progress;
      if (cue.prompt) messages.push(cue.prompt);
      if (cue.arrived) break;
    }
    const count=pattern=>reminders.filter(s=>pattern.test(s)).length;
    assert.equal(count(/长街与东路交叉口直行/),1);
    assert.equal(count(/未确认路口/),0);
    assert.ok(count(/沿长街继续行驶/)>0);
    assert.equal(count(/约500米，右转进北街/),1);
    assert.equal(count(/^沿北街继续行驶$/),1);
    assert.equal(count(/留意目的地入口/),1);
    assert.ok(messages.some(s=>s.includes('请提前安全变道')));
    assert.match(messages.at(-1),/到达驾车终点.*125.*米/);
  }
});

test('reminders stay silent on fast playback, poor fixes, waiting and stationary updates',t=>{
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const path=JSON.stringify({route:{coordinates:[point(0),point(4000)]},turns:[],roadNames:['','长街']});
  for (const rate of [5,15]) {
    const drive=createSession(path,false);
    for (let d=0;d<=4000;d+=20) assert.equal(JSON.parse(drive(d*72,rate,.92)).reminder,undefined);
  }
  const parked=createSession(path,true);
  const drive=createSession(path,true,false);
  for(let s=0;s<=100;s++){
    time+=1000;
    const fix={...point(0),speed:0,accuracy:3,heading:0,timestamp:time};
    assert.ok(JSON.parse(parked(fix,1,1)).waitingForMatch);
    assert.equal(JSON.parse(drive(fix,1,1)).reminder,undefined);
  }
  for (const [age,accuracy] of [[4000,3],[0,45]]) {
    time+=60000;
    const fix={...point(600),timestamp:time-age,speed:10,accuracy,heading:0};
    assert.equal(JSON.parse(drive(fix,1,1)).reminder,undefined);
  }
});

test('500 m advisory leaves the preceding straight junction and lane alert uninterrupted',()=>{
  const drive=createSession(JSON.stringify({route:{coordinates:[point(0),point(1500)]},
    turns:[{distance:1000,direction:'左转'}],
    junctions:[{distance:650,branches:[{selected:true,direction:'直行'}]}]}),false);
  const cues=Array.from({length:101},(_,i)=>JSON.parse(drive(i*720,1,.92)));
  assert.ok(cues.every(c=>!c.reminder?.includes('左转')));
  assert.equal(cues.filter(c=>c.prompt?.includes('本路口直行，下个路口左转')).length,1);
});

test('fork and main-road previews include a close follow-up turn once, keeping the final action short', t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  for (const live of [false,true]) for (const fork of [false,true]) {
    const first=fork?'走左侧分岔':'汇入主路';
    const path={route:{coordinates:[point(0),point(1700)]},
      guidanceSteps:fork?[{distance:900,kind:'fork',command:first,side:'left',instruction:first,road:'科星西路',toward:''}]:[],
      turns:[{distance:900,direction:fork?'左转':first,roadName:fork?'科星西路':'建材城西路',
        roadTransition:fork?undefined:'主路'},{distance:1035,direction:'左转',roadName:'黄土店南路'}]};
    const drive=createSession(JSON.stringify(path),live);
    const previews=[];
    for (let d=0;d<900;d+=10) {
      now+=1000;
      const frame=JSON.parse(drive(live?{...point(d),timestamp:now,speed:10,heading:0,accuracy:4}:d*72,1,.92));
      if (frame?.prompt) previews.push(frame);
    }
    const combined=previews.filter(f=>f.prompt.includes('随后约135米左转进入黄土店南路'));
    assert.equal(combined.length,1);
    assert.equal(combined[0].prompt,combined[0].replay);
    assert.ok(combined[0].prompt.includes(combined[0].ahead.after));
    assert.equal(previews.at(-1).prompt,first);
  }
});
