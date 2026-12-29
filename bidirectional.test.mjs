import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {routeOnLocalRoads,routeFromTileFiles,toGcj02} from './local-road-router.mjs';

const require = createRequire(import.meta.url);
const {createNavigation} = require('./miniprogram/utils/navigation');
const {weightSnapshot} = require('./miniprogram/utils/road-weights');
const engines = [routeOnLocalRoads,...['engine','workers'].map(dir =>
  require('./miniprogram/'+dir+'/local-road-router').routeOnLocalRoads)];
const position = (x,y=0) => ({longitude:116+x/85180,latitude:40+y/111195});
const node = (id,x,y) => ({type:'node',id,...position(x,y)});
const road = (id,nodes,tags={}) => ({type:'way',id,nodes,tags:{highway:'primary',name:'样例路',maxspeed:36,...tags}});
const opts = {convert:({latitude,longitude})=>({latitude,longitude}),snapLimitMeters:1};
const close = (a,b) => assert(Math.abs(a-b)<1e-6,a+' != '+b);
const line = [node(1,0),node(2,200),road(11,[1,2])];
const bypass = [...line,node(3,0,60),node(4,200,60),road(12,[1,3,4,2],{name:'绕行路'})];

test('all engines apply directed weights to partial edges, detours and ETAs without weakening hard closures',()=>{
  for (const solve of engines) {
    const plan=(edges,x,y,edgeWeights,points=[],extra={})=>solve(edges,points,position(x),position(y),{...opts,edgeWeights,...extra});
    const weight={'11:1:2':2};
    const first=plan(line,40,145);
    const slow=plan(line,40,145,weight);
    close(slow.durationSeconds, first.durationSeconds*2);
    close(slow.baseSegmentSeconds[0], first.durationSeconds);
    close(plan(line,145,40,weight).durationSeconds,first.durationSeconds);
    for (const invalid of [NaN,0,-1,Infinity,'2']) close(plan(line,40,145,{'11:1:2':invalid}).durationSeconds,first.durationSeconds);
    const detour=plan(bypass,0,200,weight,[],{alternativeCount:2,onProgress:()=>{weight['11:1:2']=1}});
    assert.equal(detour.alternatives.length,2);
    assert.deepEqual(detour.route.directedEdges,['12:1:3','12:3:4','12:4:2']);
    close(detour.alternatives[1].durationSeconds,2*plan(line,0,200).durationSeconds);
    for (const tags of ['','西向东','东向西','东西双向']) {
      const point={id:'a',name:'样例路',...position(100,2),tags};
      for (const [a,b] of [[0,200],[200,0]]) {
        const result=plan(bypass,a,b,{'12:3:4':3,'12:4:3':3},[point],{alternativeCount:2});
        assert.equal(result.alternatives.length,1);
        assert(result.route.directedEdges.every(e=>e.startsWith('12:')));
        assert.deepEqual(result.route.bindings[0].keys.sort(),['11:1:2','11:2:1']);
      }
    }
  }
});

test('nearest reverse lane on an unrelated road cannot release the original pair',()=>{
  const one={oneway:'yes'};
  const lanes=[node(1,0,12),node(2,200,12),node(3,200,32),node(4,0,32),
    node(5,200,1),node(6,0,1),road(30,[1,2],one),road(31,[3,4],one),road(32,[5,6],{...one,name:'邻街'})];
  const point={id:'a',name:'样例路',...position(85),tags:'西向东'};
  const plan=(a,b,y)=>routeOnLocalRoads(lanes,[point],position(a,y),position(b,y),opts);
  assert.equal(plan(10,190,12).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.equal(plan(190,10,32).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.deepEqual(plan(190,10,1).route.directedEdges,['32:5:6']);
  assert.equal(plan(10,190,1).reason,'NO_CLEAR_CONNECTED_ROUTE');
});

test('cached graph has no stale weight, closure or virtual endpoint after a new request',async()=>{
  const ns=[0,1,2,3].map(i=>({type:'node',id:i+1,lon:116.01+i*.002,lat:40.01}));
  const elements=[...ns,road(1,[1,2,3,4])], cache={};
  let loads=0;
  const fetchTile=async path=>({ok:true,json:async()=>path.endsWith('manifest.json')?
    {tileSize:1,bounds:[115,39,117,41],tiles:['116-40']}:(loads++,{elements})});
  const a=toGcj02(ns[0]),b=toGcj02(ns[3]);
  const p={id:'q',name:'样例路',tags:'西向东',...toGcj02({lon:116.013,lat:40.01})};
  const plan=(x,y,edgeWeights,points=[])=>routeFromTileFiles(points,x,y,{fetchTile,cache,edgeWeights});
  const first=await plan(a,b);
  const slow=await plan(a,b,{'1:2:3':3});
  close(slow.durationSeconds,first.durationSeconds+2*first.segmentSeconds[1]);
  assert.equal((await plan(a,b,null,[p])).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.equal((await plan(b,a,null,[p])).reason,'NO_CLEAR_CONNECTED_ROUTE');
  close((await plan(b,a,{'1:2:3':3})).durationSeconds,first.durationSeconds);
  assert.deepEqual(await plan(a,b),first);
  assert.equal(loads,1);
});

test('only reliable, sustained live progress changes the cost, then recovery or expiry removes it',t=>{
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const route={coordinates:[position(0),position(500)],roadNames:['','样例路'],directedEdges:['11:1:2'],
    baseSegmentSeconds:[50],segmentSeconds:[50],durationSeconds:50,turns:[]};
  const run=(live,extra={},fix={},speed=4)=>{
    const track=createNavigation({...route,...extra},{live});
    for(let i=0;i<7;i++){
      now+=2000;
      track({...position(50+i*2*speed),accuracy:5,heading:90,speed,timestamp:now,...fix});
    }
  };
  run(false);
  run(true,{trafficSignals:[75]});
  run(true,{junctions:[{distance:75}]});
  for(const fix of [{accuracy:22},{speed:0},{speed:1},{speed:9},{heading:270},{heading:undefined}]) run(true,{},fix);
  assert.deepEqual(weightSnapshot(),{});
  run(true);
  const original=weightSnapshot()['11:1:2'];
  assert(original>2.4 && original<2.6);
  assert.equal(weightSnapshot()['11:2:1'],undefined);
  now+=300000;
  assert(weightSnapshot()['11:1:2']<original);
  run(true,{},{},10);
  assert.deepEqual(weightSnapshot(),{});
  run(true);
  now+=600001;
  assert.deepEqual(weightSnapshot(),{});
});

// Small independent Dijkstra, with a linear minimum scan and no heuristic.
// Each generated way is a distinct physical segment. Test both success
// and disconnection under asymmetric costs and legal turn restrictions.
test('bidirectional search agrees with directed Dijkstra on 240 weighted trips with only/no turns',()=>{
  let seed=1711, metBoth=0, success=0, failed=0;
  const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
  for (let trial=0;trial<40;trial++) {
    const n=6, nodes=Array.from({length:n*n},(_,i)=>node(i,i%n*90,Math.floor(i/n)*90));
    const elements=[...nodes], weights={}, arcs=[], rules=[];
    const arc=(id,u,v,speed)=>{
      const a=nodes[u],b=nodes[v];
      const meters=111195*Math.hypot(a.latitude-b.latitude,(a.longitude-b.longitude)*Math.cos((a.latitude+b.latitude)*Math.PI/360));
      const key=[id,u,v].join(':');
      if(rnd()<.3) weights[key]=1+rnd()*2;
      arcs.push({id,u,v,key,cost:meters*3.6/speed*(weights[key]||1)});
    };
    for(let i=0;i<n*n;i++)for(const j of [i+1,i+n]){
      if(j>=n*n || (j===i+1 && j%n===0) || rnd()<.14)continue;
      const id=elements.length+100, speed=15+Math.floor(rnd()*65), r=rnd();
      elements.push(road(id,[i,j],{maxspeed:speed,oneway:r<.2?'yes':r<.4?'-1':'no'}));
      if(r<.2||r>=.4)arc(id,i,j,speed);
      if(r>=.2)arc(id,j,i,speed);
    }
    for(const from of arcs){
      if(rnd()>.19)continue;
      const to=arcs.find(e=>e.u===from.v&&e.v!==from.u);
      if(!to)continue;
      const only=rnd()<.45;
      rules.push({from,to,only});
      elements.push({type:'relation',tags:{type:'restriction',restriction:only?'only_right_turn':'no_left_turn'},
        members:[{role:'from',type:'way',ref:from.id},{role:'via',type:'node',ref:from.v},{role:'to',type:'way',ref:to.id}]});
    }
    function oracle(start,end){
      const pending=new Map(arcs.filter(a=>a.u===start).map(a=>[a,a.cost])), done=new Set();
      while(pending.size){
        let first, best=Infinity;
        for(const [a,c] of pending)if(c<best){best=c;first=a}
        if(first.v===end)return best;
        done.add(first);pending.delete(first);
        for(const a of arcs){
          if(done.has(a)||a.u!==first.v||a.v===first.u)continue;
          if(rules.some(r=>r.from===first && (r.only ? r.to!==a : r.to===a))) continue;
          pending.set(a,Math.min(pending.get(a)??Infinity,best+2+a.cost));
        }
      }
      return Infinity;
    }
    for(const [start,end] of [[0,35],[35,0],[5,30],[30,5],[8,23],[24,10]]){
      const expected=oracle(start,end);
      const result=routeOnLocalRoads(elements,[],nodes[start],nodes[end],{...opts,edgeWeights:weights,onProgress:p=>{
        if(p.stage==='search'&&p.forwardVisited&&p.backwardVisited)metBoth++;
      }});
      if(expected===Infinity){assert(!result.route);failed++}
      else {
        const delay=result.route.directedEdges.reduce((s,k,i)=>s+result.baseSegmentSeconds[i]*((weights[k]||1)-1),0);
        close(result.congestionSeconds,delay);
        close(result.durationSeconds,result.baseSegmentSeconds.reduce((s,x)=>s+x,0)+delay+2*(result.route.directedEdges.length-1));
        close(result.durationSeconds,expected);
        success++;
      }
    }
  }
  assert(metBoth>100 && success>100 && failed>0);
});

test('a mapped pair on the marked level is kept even when another level shares its name',()=>{
  const ground={oneway:'yes'},high={...ground,bridge:'yes',layer:'2'};
  const roads=[node(1,0,1),node(2,200,1),node(3,0,45),node(4,200,45),
    node(5,0,12),node(6,200,12),node(7,0,25),node(8,200,25),
    road(21,[2,1],ground),road(22,[3,4],ground),road(23,[6,5],high),road(24,[7,8],high)];
  const point={id:'test',name:'样例路',...position(100),tags:'西向东'};
  const go=(a,b,y)=>routeOnLocalRoads(roads,[point],position(a,y),position(b,y),opts);
  assert.deepEqual(go(5,195,45).route.bindings[0].keys.sort(),['23:6:5','24:7:8']);
  assert(go(195,5,1).route);
  assert.equal(go(195,5,12).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.equal(go(5,195,25).reason,'NO_CLEAR_CONNECTED_ROUTE');
});

test('ETA counts delay once and only recommends a detour when it saves time',()=>{
  for (const solve of engines){
    const plan=(start,end,weight)=>solve(bypass,[],position(start),position(end),{...opts,alternativeCount:2,edgeWeights:{'11:1:2':weight}});
    const clear=plan(0,200,1), moderate=plan(0,200,1.55), slow=plan(0,200,1.65);
    assert.deepEqual(moderate.route.directedEdges,clear.route.directedEdges);
    close(moderate.durationSeconds,clear.durationSeconds*1.55);
    assert(moderate.durationSeconds<moderate.alternatives[1].durationSeconds);
    assert(moderate.durationSeconds+.25*moderate.congestionSeconds>moderate.alternatives[1].durationSeconds);
    assert.deepEqual(clear.route.directedEdges,['11:1:2']);
    assert.equal(slow.alternatives.length,2);
    assert.deepEqual(slow.route.directedEdges,['12:1:3','12:3:4','12:4:2']);
    assert.equal(slow.congestionSeconds,0);
    const direct=slow.alternatives[1];
    close(direct.durationSeconds,clear.durationSeconds*1.65);
    close(direct.congestionSeconds,clear.durationSeconds*.65);
    assert(slow.durationSeconds<direct.durationSeconds);
    assert.equal(plan(200,0,3).congestionSeconds,0);
    assert.deepEqual(plan(200,0,3).route.directedEdges,['11:2:1']);
    close(plan(0,200,12).alternatives[1].congestionSeconds,2*clear.durationSeconds);
  }
});
test('short geometry segments share one measured slowdown only on the travelled stretch',()=>{
  const {observeTravel}=require('./miniprogram/utils/road-weights');
  const lengths=[0,50,60,70,80,90,100,200];
  const keys=lengths.slice(1).map((x,i)=>'7:'+i+':'+(i+1));
  const route={directedEdges:keys,baseSegmentSeconds:lengths.slice(1).map((v,i)=>(v-lengths[i])/10),
    roadNames:lengths.map(()=>'一路'),roadClasses:lengths.map(()=>'side')};
  let now=50000000;
  const run=extra=>{
    const observe=observeTravel({...route,...extra},lengths);
    for(let i=0;i<=5;i++){
      now+=2000;
      const distance=51+i*8,index=Math.floor((distance-50)/10)+1;
      observe({distance,index,difference:0,gap:0},{speed:4,accuracy:5},now,now);
    }
    return weightSnapshot(now);
  };
  assert.deepEqual(run({trafficSignals:[72]}),{});
  assert.deepEqual(run({roadNames:route.roadNames.map((x,i)=>i>3?'二路':x)}),{});
  assert.deepEqual(run({roadClasses:route.roadClasses.map((x,i)=>i>3?'main':x)}),{});
  assert.deepEqual(run({}),Object.fromEntries(keys.slice(1,5).map(k=>[k,2.5])));
  const fresh=weightSnapshot(now,true)[keys[1]];
  assert.deepEqual(fresh,{factor:2.5,remainingMs:600000});
  assert.deepEqual(weightSnapshot(now+300000,true)[keys[1]],{factor:1.75,remainingMs:300000});
  assert.deepEqual(weightSnapshot(now+600000,true),{});
  assert.deepEqual(weightSnapshot(now+600001),{});
});

test('forecast uses elapsed driving and turn time, never a later sample or the reverse direction',()=>{
  const roads=[node(5,-1000),node(6,-500),...line,road(10,[5,6,1])];
  for(const solve of engines) {
    const run=(edgeWeights,extra={})=>solve(roads,[],position(-1000),position(200),{...opts,edgeWeights,...extra});
    const free=run({});
    const [a,b,c]=free.baseSegmentSeconds;
    close(free.durationSeconds,a+b+2+c);
    const weights={'10:5:6':{factor:2,remainingMs:600000},'11:1:2':{factor:2.5,remainingMs:300000}};
    const timed=run(weights,{onProgress:()=>{weights['11:1:2'].factor=1;}});
    const extra=c*1.5*(1-(a*2+b+2)/300);
    close(timed.congestionSeconds,a+extra);
    close(timed.segmentSeconds[2],2+c+extra);
    close(timed.durationSeconds,free.durationSeconds+a+extra);
    for(const remainingMs of [0,-1,100000,NaN,Infinity,undefined]) {
      close(run({'11:1:2':{factor:3,remainingMs}}).durationSeconds,free.durationSeconds);
    }
    close(run({'11:2:1':{factor:3,remainingMs:600000}}).durationSeconds,free.durationSeconds);
  }
});

test('a sample can trigger a detour now but expire before a later arrival, even with one requested route',()=>{
  const roads=[...bypass,node(5,-1000),road(10,[5,1])];
  for(const solve of engines) for(const alternativeCount of [1,2]) {
    const run=(remainingMs,points=[])=>solve(roads,points,position(-1000),position(200),{...opts,alternativeCount,
      edgeWeights:{'11:1:2':{factor:2,remainingMs}}});
    const early=run(600000),late=run(200000),expired=run(100000);
    assert(early.route.directedEdges.includes('12:3:4'));
    assert(late.route.directedEdges.includes('11:1:2'));
    assert(late.congestionSeconds>0 && late.congestionSeconds<10);
    close(expired.congestionSeconds,0);
    assert.deepEqual(run(600000),early);
    const banned=run(100000,[{id:'a',name:'样例路',...position(100,2),tags:''}]);
    assert(banned.route.directedEdges.includes('12:3:4'));
    if (alternativeCount===2) {
      assert.equal(banned.alternatives.length,1);
      for(const result of [early,late,expired]) assert(result.durationSeconds<=result.alternatives[1].durationSeconds);
    }
  }
});
