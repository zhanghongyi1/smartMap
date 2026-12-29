import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {routeOnLocalRoads, routeFromTileFiles, toGcj02} from './local-road-router.mjs';
const require = createRequire(import.meta.url);
const {verifyCameras,verifiedRoutes} = require('./miniprogram/utils/route-validation');
const pos=(x,y=0)=>({longitude:116+x/85180, latitude:40+y/111195});
const node=(id,x,y,tags)=>({type:'node',id,...pos(x,y),tags});
const road=(id,nodes,tags={})=>({type:'way',id,nodes,tags:{name:'示例路',highway:'primary',...tags}});
const cam=(x,y=0,tags='西向东')=>({id:'A',name:'测试点',...pos(x,y),tags});
const opts={convert:p=>posFromNode(p),snapLimitMeters:3};
function posFromNode({longitude,latitude}){return {longitude,latitude}}
const data=[node(1,0),node(2,100),node(3,200),node(4,300),road(11,[1,2,3]),road(12,[3,4])];
const parallel=y=>[node(5,0,y),node(6,300,y),road(13,[5,6])];
const run=(edges,p,x,y,config=opts)=>routeOnLocalRoads(edges,[p],x,y,config);
const closed=r=>assert.equal(r.reason,'NO_CLEAR_CONNECTED_ROUTE');
test('all internal fragments of the same section are blocked, including the reverse direction',()=>{
 const p=cam(50,1);
 closed(run(data,p,pos(210),pos(280)));
 closed(run(data,p,pos(1),pos(299)));
 closed(run(data,p,pos(0),pos(300),{...opts,snapLimitMeters:240}));
 closed(run(data,p,pos(285),pos(1)));
 closed(run(data,p,pos(280),pos(210)));
});
test('a signal, a merge, a fork or a layer change terminates a section',()=>{
 for(const extra of [
  [node(3,200,0,{highway:'traffic_signals'})],
  [node(5,200,100),road(15,[5,3],{oneway:'yes'})],
  [node(5,200,100),road(15,[3,5],{oneway:'yes'})],
  [road(12,[3,4],{layer:'1',bridge:'yes'})]
 ]){
  const network=data.filter(x=>!extra.some(z=>z.id===x.id)).concat(extra);
  assert(run(network,cam(50),pos(210),pos(290)).route);
 }
});
test('close parallel roads stay open, including within the former exclusion distance',()=>{
 for(const tags of ['方向不详','东西双向','西向东','双向']){
   const r=run([...data,...parallel(8)],cam(50,3,tags),pos(0,8),pos(300,8));
   assert.equal(r.blockers.length,0);
   assert.equal(r.points[0].matched,false);
   assert.equal(r.route.bindings[0].keys.length,6);
 }
});
test('unknown heading locates the nearest road and closes both directions',()=>{
 for(const tags of ['',null,'方向不详','方向待确认']){
   closed(run(data,cam(50,-2,tags),pos(1),pos(299)));
   closed(run(data,cam(50,-2,tags),pos(299),pos(1)));
   closed(run(data,cam(50,2,tags),pos(299),pos(1)));
   closed(run(data,cam(50,2,tags),pos(1),pos(299)));
 }
 const p=cam(50,0,'');
 closed(run(data,p,pos(1),pos(299)));
 closed(run(data,p,pos(299),pos(1)));
});
test('the westbound frontage follows the original direction while a separate overpass stays open',()=>{
 const one={oneway:'yes'};
 const divided=[node(1,0),node(2,300),node(3,300,25),node(4,0,25),
  node(5,300,9),node(6,0,9),node(7,300,5),node(8,0,5),
  road(10,[1,2],one),road(11,[3,4],one),road(12,[5,6],{...one,name:'示例路辅路'}),
  road(13,[7,8],{...one,bridge:'yes',layer:1})];
 const east=p=>run(divided,p,pos(1),pos(299));
 const west=(p,y=25)=>run(divided,p,pos(299,y),pos(1,y));
 for(const tags of ['西向东','东向西','方向不详','东西双向','双向','东西双向​（高峰）','西向东、东向西','东向西（双向均拍）']){
   const p=cam(50,1,tags);
   closed(east(p)); closed(west(p));
   assert(west(p,5).route);
   const r=west(p,9);
   if (tags!=='西向东' && tags!=='方向不详') {
     closed(r);
     assert.deepEqual(west(p,5).route.bindings[0].keys.sort(),['10:1:2','11:3:4','12:5:6']);
     continue;
   }
   assert.deepEqual(r.route.bindings[0].keys.sort(),['10:1:2','11:3:4']);
   assert.equal(verifiedRoutes(r,verifyCameras([p])).length,1);
 }
 const missing=cam(50,1,null);
 closed(east(missing));
 closed(west(missing));assert(west(missing,9).route);
 const other=cam(50,24,'');
 closed(east(other));closed(west(other));
});
test('a two-way north-south restriction does not close the street crossing it',()=>{
 const edges=[...data,node(5,55,-120),node(6,55,120),road(90,[5,6])];
 const p=cam(54,0,'南北双向');
 assert(run(edges,p,pos(1),pos(299)).route);
 closed(run(edges,p,pos(55,-100),pos(55,100)));
 closed(run(edges,p,pos(55,100),pos(55,-100)));
});
test('a diagonal eastbound road near a parallel side road retains the nearest restriction',()=>{
 const edges=[node(1,0),node(2,100,100),node(3,0,10),node(4,100,110),
   road(10,[1,2]),road(11,[3,4],{name:'示例路辅路'})];
 const p=cam(50,51,'西向东');
 closed(run(edges,p,pos(0),pos(100,100)));
 assert(run(edges,p,pos(0,10),pos(100,110)).route);
});
test('bridge and surface may cross geometrically without an implicit turn or shared restriction',()=>{
 const edges=[...data,node(5,54,-100),node(6,54,100),road(90,[5,6],{bridge:'yes',layer:1})];
 assert(run(edges,cam(50),pos(54,-100),pos(54,100)).route);
 closed(run(edges,cam(50),pos(54,-100),pos(298)));
});
test('independent verification rejects changed points and missing or overlapping directed edges',()=>{
 const p=cam(50,1);
 const r=run([...data,...parallel(22)],p,pos(1,22),pos(298,22));
 const count=(s,p)=>verifiedRoutes(s,verifyCameras([p])).length;
 assert.equal(count(JSON.parse(JSON.stringify(r)),p),1);
 assert.equal(count(r,cam(50,22)),0);
 assert.equal(count(r,cam(50,1,'方向不详')),0);
 for(const bad of [{directedEdges:[]},{bindings:[]},{directedEdges:['11:1:2']},{bindings:[null]}]){
   assert.equal(count({...r,route:{...r.route,...bad}},p),0);
 }
});
test('cached graph reuses connectivity, rematches moved points, releases old exclusions and resets heading',async()=>{
 const ns=[0,1,2,3].map(i=>({type:'node',id:i+1,lon:116.01+i*.001,lat:40.01}));
 const elements=[...ns,road(1,[1,2,3,4])], cache={};
 let loads=0;
 const fetchTile=async path=>({ok:true,json:async()=>path.endsWith('manifest.json')?
 {tileSize:1,bounds:[115,39,117,41],tiles:['116-40']}:(loads++,{elements})});
 const a=toGcj02(ns[0]),b=toGcj02(ns[3]);
 const p={...cam(0),...toGcj02({lon:116.0105,lat:40.01})};
 const plan=(start,end,points)=>routeFromTileFiles(points,start,end,{fetchTile,cache});
 assert((await plan(a,b,[])).route);
 closed(await plan(a,b,[p]));
 closed(await plan(b,a,[p]));
 closed(await plan(a,b,[{...p,tags:'东向西'}]));
 closed(await plan(b,a,[{...p,tags:'东向西'}]));
 assert((await plan(b,a,[])).route);
 assert.equal(loads,1);
});

test('Yuzhi East north pin closes both directions and split links, keeping cross traffic open',()=>{
 const {readFileSync}=require('node:fs'), {gunzipSync}=require('node:zlib');
 const {elements}=JSON.parse(gunzipSync(readFileSync(new URL('./local-road-tiles/2326-801.json.gz',import.meta.url))));
 const focus=require('./miniprogram/point-data/cameras').find(p=>p.id==='SDNhb79TAl5AixB1YaE4v5FWfuULknMyyQgLtipdwb9XuOcb');
 assert.equal(focus.tags,'南北双向');
 const nodes=new Map(elements.filter(e=>e.type==='node').map(e=>[e.id,toGcj02(e)]));
 const ways=new Map(elements.filter(e=>e.type==='way').map(e=>[e.id,e]));
 const keys=[
  [143752501,13822238176,13752849235], [1114943163,13752849234,13930172981],
  [1469248091,14131448763,13760653988], [1469248092,13760653983,13474673563],
 ];
 const east=[1553230397,14131448739,13752849279];
 const local=elements.filter(e=>e.type==='node'||[...keys,east].some(([id])=>e.type==='way'&&id===e.id));
 const engines=[routeOnLocalRoads,...['engine','workers'].map(dir=>require('./miniprogram/'+dir+'/local-road-router').routeOnLocalRoads)];
 for (const plan of engines){
   const trip=([id,u,v],points)=>{
     const w=ways.get(id);
     assert(w.nodes.includes(u)&&w.nodes.includes(v));
     const a=nodes.get(u), b=nodes.get(v);
     const ratio=(focus.latitude-a.latitude)/(b.latitude-a.latitude);
     const t=id===east[0] ? .5 : ratio;
     assert(t>.03&&t<.97);
     const at=q=>({latitude:a.latitude+(b.latitude-a.latitude)*q,longitude:a.longitude+(b.longitude-a.longitude)*q});
     return plan(local,points,at(t-.025),at(t+.025),{snapLimitMeters:.35});
   };
   for(const key of keys){
     assert.deepEqual(trip(key,[]).route.directedEdges,[key.join(':')]);
     closed(trip(key,[focus]));
   }
   for (const key of keys) closed(trip(key,[{...focus,tags:'北向南'}]));
   assert.deepEqual(trip(east,[focus]).route.directedEdges,[east.join(':')]);
 }
});

test('only ordinary roads pass a main restriction to their same-direction one-way frontage',()=>{
 const engines=[routeOnLocalRoads,...['engine','workers'].map(d=>require('./miniprogram/'+d+'/local-road-router').routeOnLocalRoads)];
 for (const solve of engines) for(const [name,side,highway,ref,link] of [
    ['示例路主路','示例路辅路','primary','',true],
    ['示例路主路','示例路辅路','motorway','',false],
    ['示例路主路','示例路辅路','trunk','',false],
    ['北三环东路','北三环东路辅路','trunk','',false],
    ['滨河高架路','滨河高架路辅路','primary','',false],
    ['示例路主路','示例路辅路','trunk_link','',false],
    ['示例高架路主路','示例高架路辅路','primary','',false],
    ['京藏高速','G6辅路','motorway','G6;G110',false],
    ['示例高速','G88辅路','motorway','G88;G110',false]]){
   const lanes=[0,12,24,36,48,60].flatMap((y,i)=>[node(2*i+1,0,y),node(2*i+2,200,y)]);
   for (let i=0;i<4;i++) {
     const n=2*i+1;
     lanes.push(road(30+i,i%2?[n+1,n]:[n,n+1],{oneway:'yes',name:i<2?name:side,
       ...(i<2?{highway,ref}:{})}));
   }
   lanes.push(road(34,[9,10],{name:'另一条路辅路'}),road(35,[11,12],{name:side,bridge:'yes',layer:'1'}));
   const main={...cam(65,1,'西向东 主路'),name}, aux={...cam(65,35,'东向西 辅路'),id:'B',name:side};
   for (const [points,blockMain,blockEastSide,blockWestSide] of [
     [[main],true,link,false],[[aux],false,true,true],[[main,aux],true,true,true],
     [[{...main,tags:'东向西 主路'}],true,false,link],
     [[{...main,tags:'东西双向 主路'}],true,link,link],
     [[{...aux,tags:''}],false,true,true],[[cam(65,1,'')],true,link,false],
     [[cam(65,1,'主辅路 东西双向')],true,true,true],
   ]) {
     for (let i=0;i<4;i++) {
       const a=pos(10,i*12),b=pos(190,i*12);
       const plan=ps=>solve(lanes,ps,i%2?b:a,i%2?a:b,{...opts,alternativeCount:2});
       const direct=plan([]).route;
       assert(direct);
       const actual=plan(points);
       if (i<2 ? blockMain : i===2 ? blockEastSide : blockWestSide) closed(actual);
       else {
         assert.deepEqual(actual.route.directedEdges,direct.directedEdges);
         assert.equal(verifiedRoutes(actual,verifyCameras(points)).length,1);
       }
     }
     for (const y of [48,60]) assert(solve(lanes,points,pos(10,y),pos(190,y),opts).route);
   }
 }
});
test('Xisanqi closes its eastbound frontage while both G6 frontages remain open',()=>{
 const {readFileSync}=require('node:fs'), {gunzipSync}=require('node:zlib');
 const pins=require('./miniprogram/point-data/cameras');
 for (const [tile,id,pairs,openWays] of [
    ['2326-801','HUxcFK9eE10D92DsZNV2ymiGjW94mVXJeCnf6pKdNtPP738v',[
      [174506843,1851806775,13961883705],[242595074,13961877926,1851806776],
      [1531677547,13977412245,13961883706],[242595088,13961877961,13961877924]],[242595088]],
    ['2326-800','b00064a76055655b0ae778bc0c51a589',[
      [127693587,4712765534,610849414],[127693585,237546888,4711340630],
      [1532514909,13962689987,610849379],[1534209617,6488326433,610850315]],[1532514909,1534209617]]
 ]){
   const {elements}=JSON.parse(gunzipSync(readFileSync(new URL('./local-road-tiles/'+tile+'.json.gz',import.meta.url))));
   const pin=pins.find(p=>p.id===id);
   assert(pin);
   const nodes=new Map(elements.filter(e=>e.type==='node').map(e=>[e.id,toGcj02(e)]));
   const local=elements.filter(e=>e.type==='node'||(e.type==='way'&&pairs.some(([w])=>w===e.id)));
   for(const [way,u,v] of pairs){
     const a=nodes.get(u),b=nodes.get(v);
     const at=t=>({latitude:a.latitude+(b.latitude-a.latitude)*t,longitude:a.longitude+(b.longitude-a.longitude)*t});
     const trip=points=>routeOnLocalRoads(local,points,at(.4),at(.6),{snapLimitMeters:.2});
     assert.deepEqual(trip([]).route.directedEdges,[[way,u,v].join(':')]);
     if (!openWays.includes(way)) closed(trip([pin]));
     else {
       const open=trip([pin]);
       assert.deepEqual(open.route.directedEdges,[[way,u,v].join(':')]);
       assert.equal(verifiedRoutes(open,verifyCameras([pin])).length,1);
     }
   }
 }
});

test('long road: choose a downstream entrance by full cost, keep both directions off the closed section',()=>{
 const engines=[routeOnLocalRoads,...['engine','workers'].map(d=>require('./miniprogram/'+d+'/local-road-router').routeOnLocalRoads)];
 // Main and frontage meet again at the destination. At 1 km there is a
 // two-way connector. The next two connectors are entrances only.
 const main={name:'长途主路',highway:'motorway',oneway:'no',maxspeed:90};
 const side={name:'长途辅路',maxspeed:45};
 const ramp={name:'',highway:'motorway_link',maxspeed:36};
 const elements=[
   node(1,0),node(2,1000),node(3,3000),node(4,7500),node(5,26000),
   node(12,1000,45),node(13,3000,45),node(14,7500,45),
   road(101,[1,2,3,4,5],main),road(102,[12,13,14,5],side),
   road(110,[2,12],ramp),road(111,[13,3],{...ramp,oneway:'yes'}),road(112,[14,4],{...ramp,oneway:'yes'}),
 ];
 const p=cam(2000,1,'主路 西向东');
 for(const solve of engines){
   const plan=(edgeWeights={},extra=[],reverse=false,roads=elements)=>{
     const start=pos(0),finish=pos(26000);
     const result=solve(roads,[p,...extra],reverse?finish:start,reverse?start:finish,{...opts,edgeWeights,alternativeCount:2});
     assert(result.route);
     for(const option of result.alternatives){
       assert(!option.route.directedEdges.some(key=>key==='101:2:3'||key==='101:3:2'));
       assert(!option.blockers.length);
     }
     return result;
   };
   const early=plan();
   assert.deepEqual(early.route.directedEdges,['101:1:2','110:2:12','102:12:13','111:13:3','101:3:4','101:4:5']);
   assert(early.junctions.some(j=>j.connection?.direction==='汇入主路'));
   const later=plan({'101:3:4':3});
   assert.deepEqual(later.route.directedEdges,['101:1:2','110:2:12','102:12:13','102:13:14','112:14:4','101:4:5']);
   assert(later.junctions.some(j=>j.connection?.direction==='保持在辅路'));
   const second={...cam(6200,0,'主路 双向'),id:'B'};
   assert.deepEqual(plan({},[second]).route.directedEdges,later.route.directedEdges);
   const turnBan={type:'relation',id:501,tags:{type:'restriction',restriction:'no_left_turn'},
    members:[{type:'way',role:'from',ref:102},{type:'node',role:'via',ref:13},{type:'way',role:'to',ref:111}]};
   assert.deepEqual(plan({},[],false,[...elements,turnBan]).route.directedEdges,later.route.directedEdges);
   const stay=['101:1:2','110:2:12','102:12:13','102:13:14','102:14:5'];
   assert.deepEqual(plan({'101:3:4':3,'101:4:5':3}).route.directedEdges,stay);
   assert.deepEqual(plan({},[],true).route.directedEdges,['102:5:14','102:14:13','102:13:12','110:12:2','101:2:1']);
   // A highway discount must not force a slower re-entry merely because
   // there are 20+ km in the trip. Both connectors take time to traverse.
   const fastSide=elements.map(e=>e.type==='way'&&e.id===102?road(102,e.nodes,{...side,maxspeed:90}):e);
   assert.deepEqual(plan({},[],false,fastSide).route.directedEdges,stay);
 }
});
