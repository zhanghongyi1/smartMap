import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {routeOnLocalRoads} from './local-road-router.mjs';
const require=createRequire(import.meta.url);
const {createNavigation,createSimulation}=require('./miniprogram/utils/navigation');
const position=(x,y=0)=>({longitude:116+x/(111195*Math.cos(40*Math.PI/180)),latitude:40+y/111195});
const road={coordinates:[position(0),position(500)],turns:[{distance:210,direction:'左转'}],
  originGapMeters:30,roadNames:['','示例路'],distanceMeters:500,durationSeconds:60};
function clock(t){
  let time=100000;
  t.mock.method(Date,'now',()=>time);
  return (x,y=0,extra={})=>({...position(x,y),accuracy:5,speed:10,timestamp:(time+=1000),...extra});
}
test('walking, a stationary fix on the opposite side, and imprecise GPS never consume the first turn',t=>{
 const loc=clock(t),nav=createNavigation(road,{confirmDeparture:true});
 for(const fix of [loc(0,30,{speed:0}),loc(10,8,{speed:0}),loc(15,0,{speed:1.5}),loc(24,0,{accuracy:31}),loc(28,0)]){
   const cue=nav(fix);
   assert(cue.awaitingDeparture);
   assert(!cue.position && !cue.audio && !cue.speech && !cue.offRoute && !cue.reroute && !cue.trip);
 }
 const joined=nav(loc(40));
 assert.equal(joined.audio,'left');
 assert.equal(joined.bearing,90);
 assert(!nav(loc(40,0,{speed:0})).awaitingDeparture);
 assert(!nav(loc(51)).audio);
 assert.equal(createSimulation(road)(0,1).audio,'left');
});
test('a moving vehicle on the wrong carriageway never snaps across and requests one directional replan',t=>{
 const loc=clock(t),nav=createNavigation(road,{confirmDeparture:true});
 let reroutes=0;
 for(let x=180;x>=60;x-=10){
   const cue=nav(loc(x,9,{heading:270}));
   assert(cue.awaitingDeparture && !cue.position && !cue.offRoute && !cue.audio);
   if(cue.reroute){
     reroutes++;
     assert.equal(cue.departureFix.heading,270);
     assert(cue.startGap>0);
   }
 }
 assert.equal(reroutes,1);
});
test('parking lot approach cannot trigger a turn on the street before alignment',t=>{
 const loc=clock(t),nav=createNavigation(road,{confirmDeparture:true});
 for(const y of [31,22,13,4,0]) {
   const cue=nav(loc(1,y,{heading:180}));
   assert(cue.awaitingDeparture && !cue.audio);
 }
 let joined;
 for(const x of [8,19,30,41]){
   const cue=nav(loc(x,0,{heading:90}));
   if(cue.audio) joined=cue;
 }
 assert.equal(joined?.audio,'left');
});
test('position drift with speed omitted stays put, then sustained displacement confirms direction',t=>{
 const loc=clock(t),nav=createNavigation(road,{confirmDeparture:true});
 for(let i=0;i<10;i++)assert(nav(loc(i,1,{speed:-1})).awaitingDeparture);
 const a=nav(loc(22,1,{speed:-1})),b=nav(loc(34,1,{speed:-1})),c=nav(loc(46,1,{speed:-1}));
 assert([a,b,c].some(cue=>cue.audio==='left'));
});
const n=(id,x,y=0)=>({type:'node',id,...position(x,y)});
const way=(id,nodes,tags={})=>({type:'way',id,nodes,tags:{highway:'tertiary',name:'示例路',oneway:'yes',...tags}});
const options={convert:p=>({longitude:p.longitude,latitude:p.latitude}),snapLimitMeters:240,alternativeCount:2};
const network=[n(1,-300),n(2,550),n(3,550,14),n(4,-300,14),n(5,-520,14),
 way(10,[1,2]),way(11,[3,4,5]),way(12,[2,3],{name:'连接路'})];
for(const [name,route] of [['source',routeOnLocalRoads],['page',require('./miniprogram/engine/local-road-router').routeOnLocalRoads],['worker',require('./miniprogram/workers/local-road-router').routeOnLocalRoads]]){
 test(name+' starts on the accessible side even if going to the far side would be faster',()=>{
   const r=route(network,[],position(0,-16),position(-510,14),options);
   assert(r.route);
   for(const a of r.alternatives){
     assert.equal(a.route.coordinates[0].latitude,40);
     assert(a.route.coordinates.some(p=>p.longitude===position(550).longitude));
   }
   const missing=route(network.slice(0,-1),[],position(0,-16),position(-510,14),options);
   assert.equal(missing.reason,'NO_CLEAR_CONNECTED_ROUTE');
 });
 test(name+' a mapped community driveway is followed out to its real junction',()=>{
   const park=[...network,n(6,-200,-13),n(7,300,-13),way(14,[6,7,2],{highway:'residential',name:'小区内部路'})];
   const r=route(park,[],position(0,-12),position(-510,14),options);
   assert.equal(r.route.roadNames[1],'小区内部路');
   assert(r.route.coordinates.some(p=>p.longitude===position(300,-13).longitude));
 });
 test(name+' measured direction on a two-way centerline beats a shortcut in the opposite direction',()=>{
   const roads=[n(1,-500),n(2,500),n(3,500,100),n(4,-500,100),
     way(11,[1,2],{oneway:'no'}),way(12,[2,3,4,1])];
   const result=route(roads,[],position(0),position(-480),{...options,originHeading:90,snapLimitMeters:10});
   assert(result.route.coordinates[1].longitude>116);
 });
}
test('preview keeps the selected position apart from the road start, changing the exit preserves the destination',async t=>{
 let page;
 global.Page=def=>page=def;
 global.wx={nextTick(cb){cb()},createMapContext(){return {includePoints({points}){assert.equal(points.length,2)}}}};
 require('./miniprogram/pages/map/index');
 t.after(()=>{delete global.Page;delete global.wx});
 page.setData=(patch,cb)=>{Object.assign(page.data,patch);cb?.()};
 page.visible=true;
 const origin=position(0,30),destination=position(500);
 page.selectedEndpoints={origin,destination};
 page.data.origin='示例小区';page.data.destination='公园';
 page.applyRoute({alternatives:[road]},'116,40','116.1,40');
 assert.equal(page.data.originGap,30);
 assert.equal(page.data.driverView,false);
 assert.equal(page.data.markers.find(m=>m.id===4).latitude,origin.latitude);
 assert.equal(page.data.markers.find(m=>m.id===1).latitude,40);
 assert(!page.data.markers.some(m=>m.iconPath.includes('vehicle')));
 page.chooseExit();assert.equal(page.data.query,'');
 page.closeSheet();assert.equal(page.activeRoute,road);
 page.chooseExit();
 let planned=0;
 page.plan=()=>{planned++};
 const gate={...position(20),name:'车行南门'};
 page.applyPlace(gate);
 assert.equal(page.data.destination,'公园');
 assert.equal(page.selectedEndpoints.destination,destination);
 assert.equal(page.selectedEndpoints.origin,gate);
 assert.equal(planned,1);
});
test('actual live page waits through a long stop then replans with observed heading and resumes after reconfirmation',async t=>{
 const loc=clock(t);
 const planner=require('./miniprogram/utils/local-planner');
 const requests=[];
 const replacement={...road,coordinates:[position(110,10),position(-500,10)],originGapMeters:0,turns:[{distance:160,direction:'右转'}]};
 let page,listener,solved;
 const planned=new Promise(resolve=>{solved=resolve});
 t.mock.method(planner,'planRoute',async input=>{requests.push(input);return {alternatives:[replacement]}});
 global.Page=def=>page=def;
 global.wx={nextTick(cb){cb()},createInnerAudioContext(){return {onError(){},play(){},stop(){}}},
 requirePrivacyAuthorize:o=>o.success(),getSetting:o=>o.success({authSetting:{}}),authorize:o=>o.success(),
 startLocationUpdate:o=>o.success(),stopLocationUpdate(){},onLocationChange:cb=>listener=cb,offLocationChange(){}};
 const path=require.resolve('./miniprogram/pages/map/index');
 delete require.cache[path];require(path);
 t.after(()=>{page.stop();delete global.Page;delete global.wx});
 page.setData=(p,cb)=>{Object.assign(page.data,p);cb?.();if(p.replanning===false&&requests.length)solved()};
 page.onLoad();
 const events=[];
 page.speak=name=>events.push(name);
 page.activeRoute=road;page.routeMarkers=[];
 page.tripDestination={...position(-500,10),name:'目的地'};
 page.plannedLiveOrigin=position(0);
 await page.navigationAction();
 for(let i=0;i<8;i++)listener(loc(150,10,{speed:0}));
 assert.equal(page.data.driverView,false);
 assert.equal(page.data.guidance.maneuver,null);
 assert.equal(page.data.markers.at(-1).iconPath,'/assets/route-position.png');
 assert.equal(page.data.awaitingDeparture,true);
 assert.equal(requests.length,0);
 for(let x=150;x>=100;x-=10)listener(loc(x,10,{heading:270}));
 assert.equal(requests.length,1);
 await planned;
 assert.equal(requests[0].originHeading,270);
 assert.deepEqual(events,['start','reroute']);
 assert.equal(page.data.awaitingDeparture,true);
 for(const x of [90,80,70])listener(loc(x,10,{heading:270}));
 assert.equal(page.data.awaitingDeparture,false);
 assert.equal(page.data.driverView,true);
 assert.equal(page.data.guidance.maneuver.direction,'右转');
 assert.deepEqual(events,['start','reroute','right']);
});
test('a fallback against actual travel or on a distant parallel lane leaves live departure pending without audio',async t=>{
 const loc=clock(t);
 const planner=require('./miniprogram/utils/local-planner');
 const {replan}=require('./miniprogram/pages/map/navigation/replanning');
 const alarms=[];
 const ctx={data:{mode:'live',navigating:true,awaitingDeparture:true},locationRequested:true,
   setData(patch){Object.assign(this.data,patch)},watchForFix(){},speak(key){alarms.push(key)},
   resetNavigationPose(){assert.fail('unconfirmed route accepted')}};

 for(const coords of [[position(0),position(300)],[position(0,14),position(-300,14)]]){
   const fn=t.mock.method(planner,'planRoute',async()=>({alternatives:[{coordinates:coords}]}));
   await replan.call(ctx,loc(0,0,{heading:270}),position(-300));
   fn.mock.restore();
   assert.equal(ctx.data.guidanceStatus,'正在确认出发道路');
   assert.equal(ctx.data.replanError,'');
   assert.equal(ctx.data.replanning,false);
   assert.equal(ctx.data.awaitingDeparture,true);
   assert.deepEqual(alarms,[]);
 }
});
test('a short median link returning onto the same road gives one U-turn, not a left turn onto the crossing',()=>{
 const {createRouteReplay}=require('./miniprogram/engine/route-planner');
 const coordinates=[position(0),position(64),position(64,14),position(-400,14)];
 const names=['','示例路','交叉路','示例路'];
 const replay=createRouteReplay(coordinates,names);
 assert.deepEqual(replay.turns.map(t=>[t.direction,t.roadName]),[['掉头','示例路']]);
 const junctions=[64,78].map(distance=>({distance,branches:[{direction:'左转',selected:true}]}));
 const sim=createSimulation({...road,coordinates,roadNames:names,turns:replay.turns,junctions});
 const first=sim(0,1);
 assert.equal(first.audio,'uturn');
 assert.equal(first.branches[0].direction,'掉头');
 assert.equal(sim(70*72,1).maneuver,null);
 assert(!createRouteReplay(coordinates,[...names.slice(0,3),'另一条路']).turns.some(t=>t.direction==='掉头'));
 assert(!createRouteReplay([...coordinates.slice(0,3),position(400,14)],names).turns.some(t=>t.direction==='掉头'));
});
