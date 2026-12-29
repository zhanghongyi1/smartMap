import assert from 'node:assert/strict';
import test from 'node:test';
import { routeOnLocalRoads as ios, routeFromTileFiles, toGcj02 } from './shared/engine/local-road-router.js';
import { verifyCameras, verifiedRoutes } from './shared/utils/route-validation.js';
import { routeOnLocalRoads as web } from './local-road-router.mjs';

const point = (x,y=0) => ({longitude:116+x/85180,latitude:40+y/111195});
const node = (id,x,y) => ({type:'node',id,...point(x,y)});
const way = (id,nodes,name,tags={}) => ({type:'way',id,nodes,tags:{highway:'primary',name,...tags}});
const options = {convert:({longitude,latitude})=>({longitude,latitude}),snapLimitMeters:2,alternativeCount:4};
const closure = {id:'A',name:'滨河路',...point(300),tags:'主路 双向'};

// The frontage has its own junction halfway along the closed main section.
function corridor(main='滨河路主路',side='滨河路辅路',tags={}) {
  return [
    node(1,0),node(2,1000),node(3,1500),
    node(11,0,45),node(12,500,45),node(13,1000,45),node(14,1500,45),
    node(21,0,-50),node(22,1000,-50),node(23,1500,-50),
    way(100,[1,2,3],main,tags),way(101,[11,12,13,14],side,{oneway:'yes'}),
    way(102,[23,22,21],side,{oneway:'yes'}),
    way(110,[21,1,11],'西街'),way(111,[22,2,13],'东街'),way(112,[3,14],'东二街'),
    node(31,500,200),way(113,[12,31],'中街'),
  ];
}

for (const [platform,solve] of [['iOS',ios],['Web',web]]) {
  test(platform+' a same-direction one-way frontage is blocked regardless of mapped node order',()=>{
    const camera = {...closure,tags:'主路 西向东'};
    for (const [nodes,oneway] of [[[11,12],'yes'],[[12,11],'-1']]) {
      const roads = [
        node(1,0),node(2,1000),way(100,[1,2],'滨河路主路',{oneway:'yes'}),
        node(11,0,45),node(12,1000,45),way(101,nodes,'滨河路辅路',{oneway}),
      ];
      const plan = cameras=>solve(roads,cameras,point(200,45),point(800,45),options);
      assert.ok(plan([]).route);
      assert.equal(plan([camera]).reason,'NO_CLEAR_CONNECTED_ROUTE');
    }
  });

  test(platform+' only a one-way frontage following the original restricted direction is linked',()=>{
    for (const [tags,eastbound] of [['主路 西向东',true],['主路 东向西',false]]) {
      const camera = {...closure,tags};
      for (const [oneway,forward] of [['yes',true],['-1',false],['no',true],['no',false]]) {
        const roads = [
          node(1,0),node(2,1000),way(100,[1,2],'滨河路主路'),
          node(11,0,45),node(12,1000,45),way(101,[11,12],'滨河路辅路',{oneway}),
        ];
        const plan = cameras=>solve(roads,cameras,point(forward?200:800,45),point(forward?800:200,45),options);
        assert.ok(plan([]).route);
        const result = plan([camera]);
        if (forward===eastbound && oneway!=='no') assert.equal(result.reason,'NO_CLEAR_CONNECTED_ROUTE');
        else assert.ok(result.route, tags+' '+oneway+' '+forward);
        const own = {...closure,id:'B',...point(500,45),tags:'辅路 双向'};
        assert.equal(plan([camera,own]).reason,'NO_CLEAR_CONNECTED_ROUTE');
      }
    }
  });

  test(platform+' the reverse carriageway of a diagonal divided road cannot extend a single heading',()=>{
    const roads = [
      node(1,0,0),node(2,1000,1000),way(100,[1,2],'滨河路主路',{oneway:'yes'}),
      node(3,0,12),node(4,1000,1012),way(101,[4,3],'滨河路主路',{oneway:'yes'}),
      node(11,0,-60),node(12,1000,940),way(102,[11,12],'滨河路辅路',{oneway:'yes'}),
      node(13,0,72),node(14,1000,1072),way(103,[14,13],'滨河路辅路',{oneway:'yes'}),
    ];
    const plan = (from,to,offset,tags)=>solve(roads,[{...closure,...point(400,400),tags}],
      point(from,from+offset),point(to,to+offset),options);
    assert.equal(plan(200,800,-60,'主路 西向东').reason,'NO_CLEAR_CONNECTED_ROUTE');
    assert.ok(plan(800,200,72,'主路 西向东').route);
    assert.equal(plan(800,200,72,'主路 东向西').reason,'NO_CLEAR_CONNECTED_ROUTE');
    assert.ok(plan(200,800,-60,'主路 东向西').route);
  });

  test(platform+' a two-direction restriction closes both one-way frontages and retains unrelated detours',()=>{
    const roads = corridor();
    const detour = [node(41,0,62),node(42,1000,62),way(120,[11,41,42,13],'滨江路辅路')];
    for (const [from,to] of [[0,1000],[1000,0]]) {
      const route = elements=>solve(elements,[closure],point(from),point(to),options);
      assert.equal(route(roads).reason,'NO_CLEAR_CONNECTED_ROUTE');
      const result = route([...roads,...detour]);
      assert.ok(result.alternatives?.length);
      for (const candidate of result.alternatives) {
        assert.ok(candidate.route.roadNames.includes('滨江路辅路'));
        assert.ok(!candidate.route.roadNames.includes('滨河路辅路'));
        assert.deepEqual(candidate.blockers,[]);
      }
      if (solve===ios) {
        assert.equal(verifiedRoutes(result,verifyCameras([closure])).length,result.alternatives.length);
      }
    }
  });

  test(platform+' confines the closure to overlapping sections, including partial starts and finishes',()=>{
    const solveSide = (from,to,y=45)=>solve(corridor(),[closure],point(from,y),point(to,y),options);
    assert.equal(solveSide(600,900).reason,'NO_CLEAR_CONNECTED_ROUTE');
    assert.ok(solveSide(1100,1400).route);
    assert.ok(solveSide(1400,1100,-50).route);
  });

  test(platform+' pairs plain names and motorway numbers without blocking a crossing or distant road',()=>{
    for (const [main,side,ref] of [['北清路','北清路辅路'],['京藏高速','G6辅路'],
      ['京港澳高速公路','G4辅路','G107;G4'],['国科西路','国科西路（辅道）']]) {
      const roads = corridor(main,side,{ref});
      const cameras = [{...closure,name:main,tags:'东西双向'}];
      assert.equal(solve(roads,cameras,point(0),point(1000),options).reason,'NO_CLEAR_CONNECTED_ROUTE');
      // Cross the closed section away from the point's own review radius.
      const extra = [node(51,600,-150),node(52,600,150),node(53,1000,150),
        way(130,[51,52,53],side,{oneway:'yes'})];
      assert.ok(solve([...roads,...extra],cameras,point(600,-150),point(1000,150),options).route);
    }
  });

  test(platform+' keeps a separate road level open',()=>{
    const bridge = corridor('滨河路主路','滨河路辅路',{layer:'1',bridge:'yes'});
    const result = solve(bridge,[closure],point(0),point(1000),options);
    assert.ok(result.route.roadNames.includes('滨河路辅路'));
  });

  test(platform+' a frontage-only restriction leaves the main road open',()=>{
    const cameras = [{...closure,...point(300,45),tags:'双向 辅路'}];
    const result = solve(corridor(),cameras,point(0),point(1000),options);
    assert.deepEqual(result.route.roadNames,['','滨河路主路']);
  });
}

test('iOS rebinds frontage restrictions on a cached network and clears them after removal',async()=>{
  const elements = corridor().map(e=>e.type==='node' ? {...e,lon:e.longitude,lat:e.latitude} : e);
  const cache = {};
  let loads = 0;
  const fetchTile = async path=>({ok:true,json:()=>{
    if (path.endsWith('manifest.json')) return {bounds:[115.9,39.9,116.2,40.2],tileSize:.05,tiles:['2320-800']};
    loads++;
    return {elements};
  }});
  const at = (x,y)=>toGcj02({lon:point(x,y).longitude,lat:point(x,y).latitude});
  const plan = cameras=>routeFromTileFiles(cameras,at(0,45),at(1000,45),{cache,fetchTile});
  const camera = {...closure,...at(300,0)};
  assert.ok((await plan([])).route);
  assert.equal((await plan([camera])).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.equal((await plan([{...camera}])).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.ok((await plan([{...camera,tags:'主路 东向西'}])).route);
  assert.equal((await plan([{...camera,tags:'主路 西向东'}])).reason,'NO_CLEAR_CONNECTED_ROUTE');
  assert.ok((await plan([])).route);
  assert.equal(loads,1);
});

test('iOS carries blocked frontage edge keys into independent route validation',()=>{
  const roads = [...corridor(),node(41,0,62),node(42,1000,62),way(120,[11,41,42,13],'滨江路')];
  const result = ios(roads,[closure],point(0),point(1000),{...options,alternativeCount:1});
  const review = verifyCameras([closure]);
  assert.equal(verifiedRoutes(result,review).length,1);
  const keys = result.route.bindings[0].keys;
  for (const key of ['101:11:12','101:12:13','102:22:21']) {
    assert.ok(keys.includes(key),key);
  }
  assert.ok(!keys.includes('101:13:14'));
  assert.ok(!keys.includes('102:23:22'));
  result.route.directedEdges[1] = '101:12:13';
  assert.equal(verifiedRoutes(result,review).length,0);
});
