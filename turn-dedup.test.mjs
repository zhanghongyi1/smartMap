import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createNavigation,createSimulation}=require('./miniprogram/utils/navigation');
const {chooseClips}=require('./miniprogram/utils/spoken-guidance');
const {decisionTurns}=require('./miniprogram/utils/road-ahead');
const pack=require('./miniprogram/guide-voice');
const point=m=>({latitude:40+m/111195,longitude:116});
const straight=distance=>({distance,branches:[{direction:'直行',selected:true},{direction:'右转'}]});
const road={coordinates:[point(0),point(1800)],roadNames:['','同成街'],trafficSignals:[],
  turns:[{distance:1500,direction:'右转',roadName:'育知路'}]};
function prompts(r,mode,t) {
  const live=createNavigation(r),sim=createSimulation(r),out=[];
  for(let m=0;m<1750;m+=10){
    t.time+=1000;
    const cue=mode==='live'?live({...point(m),accuracy:5,speed:10,timestamp:t.time}):sim(m*72,1);
    if(cue?.audio)out.push({m,stage:cue.speech.stage,at:cue.turnAt,ids:chooseClips(cue.speech,pack)});
  }
  return out;
}
for(const mode of ['live','simulation']){
  test(mode+' previous warning replaces the 1 km, 500 m and preparation cues',t=>{
    const clock={time:100000};t.mock.method(Date,'now',()=>clock.time);
    const heard=prompts({...road,junctions:[straight(1050)]},mode,clock);
    assert.deepEqual(heard.map(h=>h.stage),['previous','now']);
    assert.deepEqual(heard[0].ids,['pass-straight','next-junction','do-right',pack.roads['育知路'],'change-lane']);
    assert(heard[0].m<1050 && heard[1].m>=1400 && heard[1].m<=1450);
  });
  test(mode+' a linked right turn counts as its preparation, final confirmation still plays',t=>{
    const clock={time:100000};t.mock.method(Date,'now',()=>clock.time);
    const r={...road,turns:[{distance:1300,direction:'左转'},...road.turns]};
    const heard=prompts(r,mode,clock);
    assert.deepEqual(heard.map(h=>[h.at,h.stage]),[[1300,'prepare'],[1300,'now'],[1500,'now']]);
    assert(heard[0].ids.includes('after-turn') && heard[0].ids.includes('do-right'));
    assert(heard[0].ids.includes(pack.roads['育知路']));
    assert.equal(heard.flatMap(h=>h.ids).filter(id=>id==='do-right').length,2);
  });
  test(mode+' concurrent crossing and distance windows cannot start consecutive competing previews',t=>{
    const clock={time:100000};t.mock.method(Date,'now',()=>clock.time);
    const heard=prompts({...road,junctions:[straight(1315),straight(1365)]},mode,clock);
    assert.deepEqual(heard.map(h=>h.stage),['previous','now']);
    assert(heard[0].m>=1320 && heard[0].m<1365);
  });
}
test('a clipped linked instruction never consumes the next direction',()=>{
  const sim=createSimulation({...road,turns:[{distance:120,direction:'左转'},{distance:320,direction:'右转'}]});
  const first=chooseClips(sim(0,1).speech,pack);
  assert(!first.includes('do-right'));
  assert.equal(sim(135*72,1).audio,'right');
});
test('same-road arc is filtered only with continuous geometry, matching names and no mapped decision',()=>{
  const coordinates=[point(0)];
  for(const angle of [25,17,9,1,-7,-15,-23,-31,-39]){
    const p=coordinates.at(-1),a=angle*Math.PI/180;
    coordinates.push({latitude:p.latitude+Math.cos(a)*0.00009,longitude:p.longitude+Math.sin(a)*0.00009/0.766});
  }
  const r={coordinates,roadNames:coordinates.map(()=>'回龙观西大街'),junctions:[],trafficSignals:[],
    turns:[{distance:40,point:coordinates[4],direction:'左转',roadName:''}]};
  assert.deepEqual(decisionTurns(r),[]);
  assert.equal(createSimulation(r)(0,1).audio,undefined);
  for(const keep of [{junctions:[straight(41)]},{trafficSignals:[41]},{junctions:undefined},{trafficSignals:undefined},
    {turns:[{...r.turns[0],roadTransition:'辅路'}]},{turns:[{...r.turns[0],roadName:'新街'}]},
    {roadNames:r.roadNames.map((name,i)=>i>4?'新街':name)}]){
    assert.equal(decisionTurns({...r,...keep}).length,1);
  }
});
for (const mode of ['live','simulation']) {
  for(const gap of [15,35]){
    test(mode+' adjacent '+gap+' m opposing decisions are heard together before the first turn',t=>{
      const clock={time:100000};t.mock.method(Date,'now',()=>clock.time);
      const turns=[{distance:1300,direction:'右转'},{distance:1300+gap,direction:'左转'}];
      const junctions=[straight(1000),...turns.map(({distance,direction})=>({distance,branches:[{direction,selected:true}]}))];
      const heard=prompts({...road,turns,junctions},mode,clock);
      assert.equal(heard.length,2);
      assert(heard[0].ids.includes('change-lane'));
      assert(heard[1].m < 1300);
      assert.deepEqual(heard[1].ids.slice(-3),['do-right',gap===15?'after-turn':'then-30','do-left']);
      assert(!heard[1].ids.includes('change-lane'));
      assert.equal(heard.flatMap(e=>e.ids).filter(v=>v==='do-left').length,1);
    });
  }
  test(mode+' no far or 500 m repeated straight fork',t=>{
    const clock={time:100000};t.mock.method(Date,'now',()=>clock.time);
    const heard=prompts({...road,turns:[],junctions:[{distance:1500,fork:'分岔直行'}]},mode,clock);
    assert.deepEqual(heard.map(h=>h.stage),['prepare','now']);
  });
}
test('late first fix does not consume a turn and a short audio budget preserves the second action',t=>{
  const turns=[{distance:90,direction:'右转'},{distance:125,direction:'左转'}];
  const live=createNavigation({...road,turns});
  const time=100000;t.mock.method(Date,'now',()=>time);
  assert.equal(live({...point(0),accuracy:5,speed:10,timestamp:time-4000}).audio,undefined);
  assert.equal(live({...point(0),accuracy:5,speed:10,timestamp:time}).audio,'right');
  const sim=createSimulation({...road,turns});
  const cue=sim(70*72,1);
  assert.deepEqual(chooseClips(cue.speech,pack),['do-right']);
  assert.equal(sim(95*72,1).audio,'now-left');
});
test('interruption restores the second turn only if the linked phrase was not completed',t=>{
  const player=require('./miniprogram/pages/map/navigation/voice');
  let ended;
  global.wx={createInnerAudioContext:()=>({onEnded(cb){ended=cb},offEnded(){ended=null},onError(){},play(){},stop(){}})};
  t.after(()=>delete global.wx);
  for(const complete of [false,true]){
    const page={...player,data:{},setData(p){Object.assign(this.data,p)}};
    page.initializeVoice();
    const sim=createSimulation({...road,turns:[{distance:180,direction:'右转'},{distance:215,direction:'左转'}]});
    const cue=sim(100*72,1);
    page.speak(cue.audio,cue.speech);
    assert(ended);
    ended();
    if (complete) while(ended) ended();
    page.stopVoice();
    assert.equal(sim(185*72,1).audio,complete?undefined:'now-left');
  }
});
