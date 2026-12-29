import test from 'node:test';
import assert from 'node:assert/strict';
import {matchTraffic} from './miniprogram/utils/route-traffic.js';
import traffic from './miniprogram/pages/map/navigation/traffic.js';
import voice from './miniprogram/pages/map/navigation/voice.js';
import guidance from './miniprogram/pages/map/navigation/guidance.js';

const route={coordinates:[{latitude:40,longitude:116},{latitude:40.02,longitude:116}],distanceMeters:2224};
const source={polyline:[40,116,3000,0,3000,0,4000,0,4000,0,6000,0],
  speed:[{polyline_idx:[2,4],level:2}],steps:[{speed:[{polyline_idx:[6,8],level:4}]}]};

test('alerts require a sustained same-direction match, stop at the next decision, and expire',()=>{
  const snapshot = matchTraffic(route,source,1000);
  assert.equal(snapshot.runs.length,2);
  assert.equal(snapshot.next(0,300,2000),null);
  assert.equal(snapshot.next(0,800,2000),300);
  assert.equal(snapshot.next(50,800,80000),null);
  assert.equal(snapshot.next(670,1600,61000),null);
  assert.equal(snapshot.next(670,1600,62000),450);
  assert.equal(matchTraffic(route,source,0).next(0,800,180001),null);
  assert.equal(matchTraffic(route,{...source,polyline:[40.02,116,-3000,0,-3000,0,-4000,0,-4000,0,-6000,0]}),null);
  assert.equal(matchTraffic(route,{...source,polyline:[40,116.001,...source.polyline.slice(2)]}),null);
  assert.equal(matchTraffic(route,{...source,polyline:[40,116,3000]}),null);
  assert.deepEqual(matchTraffic(route,{polyline:[40,116,3000,0,1000,0],speed:source.speed}).runs,[]);
});

test('traffic lookup requires confirmation and cannot replace a local plan or attach to a different route',async t=>{
  let confirm=false, calls=0, change=false;
  const page={...traffic,data:{},activeRoute:route,setData(patch){Object.assign(this.data,patch)}};
  const original=JSON.stringify(route);
  global.wx={showModal(o){o.success({confirm})},request(o){
    calls++;
    assert.ok(o.data.waypoints.split(';').length <= 24);
    assert.equal(o.data.get_speed,1);
    if (change) page.activeRoute={...route};
    o.success({statusCode:200,data:{status:0,result:{routes:[source]}}});
  }};
  t.after(()=>{delete global.wx});
  await page.checkRouteTraffic();
  assert.equal(calls,0);
  confirm=true;
  await page.checkRouteTraffic();
  assert.equal(calls,1);
  assert.equal(page.routeTraffic.runs.length,2);
  assert.equal(JSON.stringify(route),original);
  page.routeTraffic=null;
  change=true;
  await page.checkRouteTraffic();
  assert.equal(page.routeTraffic,null);
});

test('alerts-only suppresses turns and near-end prompts, mute also suppresses alerts',t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const heard=[],settings={};
  global.wx={setStorageSync(key,value){settings[key]=value}};
  t.after(()=>{delete global.wx});
  const page={...voice,...guidance,data:{voiceRate:1,mode:'live',reminders:true},
    setData(patch){Object.assign(this.data,patch)},audio:{onEnded(){},offEnded(){},stop(){},play(){heard.push(this.src)}}};
  const step=(n,remaining=200)=>page.roadReminder({progress:n,remaining},{timestamp:now,accuracy:5,speed:10});
  page.setSoundMode({detail:{value:1}});
  assert.equal(settings['smartmap.alertsOnly'],true);
  page.speak('left');
  step(0);
  now+=10000;
  step(110);
  assert.deepEqual(heard,[]);
  page.routeTraffic=matchTraffic(route,source,now);
  step(120);
  assert.match(page.data.trafficWarning,/拥堵/);
  assert.deepEqual(heard,['/guide-voice/do-congestion.m4a']);
  page.setSoundMode({detail:{value:2}});
  page.speak('arrived');
  assert.equal(heard.length,1);
  page.setSoundMode({detail:{value:0}});
  now+=10000;
  step(235);
  assert.equal(heard[1],'/guide-voice/do-near-end.m4a');
  page.stopVoice();
  now+=10000;
  step(350);
  assert.equal(heard.length,2);
});
