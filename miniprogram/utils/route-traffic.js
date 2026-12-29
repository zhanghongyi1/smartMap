// A user-requested traffic snapshot is advisory. Never substitute provider
// geometry for the locally verified route, or feed it back into planning.
const {createRouteReplay} = require('../engine/route-planner');
const {call} = require('./permissions');

function matchTraffic(route, provider, receivedAt = Date.now()) {
  const raw = provider?.polyline;
  if (!Array.isArray(raw) || raw.length < 4 || raw.length % 2 || !raw.every(Number.isFinite)) return null;
  const anchor = route.coordinates[0];
  const scale = 111195 * Math.cos(anchor.latitude * Math.PI / 180);
  const project = p => [(p.longitude-anchor.longitude)*scale,(p.latitude-anchor.latitude)*111195];
  const points = [], levels = [];
  let latitude = raw[0], longitude = raw[1];
  for (let i=0; i<raw.length; i+=2) {
    if (i) { latitude += raw[i]/1e6; longitude += raw[i+1]/1e6; }
    if (Math.abs(latitude)>90 || Math.abs(longitude)>180) return null;
    points.push(project({latitude,longitude}));
  }
  const spans = [...(provider.speed || []), ...(provider.steps || []).flatMap(s=>s.speed || [])];
  for (const span of spans) {
    if (![0,1,2,4].includes(span?.level) || !Array.isArray(span.polyline_idx) ||
        span.polyline_idx.length!==2 || !span.polyline_idx.every(Number.isInteger)) continue;
    const [a,b] = span.polyline_idx.map(i=>Math.floor(i/2));
    if (a<0 || a>=b || b>=points.length) continue;
    for (let i=a; i<b; i++) levels[i] = span.level;
  }
  const grid = new Map(), cell = v => Math.floor(v/70);
  levels.forEach((level,i)=>{
    const [x,y] = points[i], [u,v] = points[i+1];
    const dx=u-x, dy=v-y, length=Math.hypot(dx,dy);
    if (length<.5 || length>5600) return;
    const segment = {x,y,dx,dy,length,level};
    for (let a=cell(Math.min(x,u)-12); a<=cell(Math.max(x,u)+12); a++) {
      for (let b=cell(Math.min(y,v)-12); b<=cell(Math.max(y,v)+12); b++) {
        const key = a+':'+b;
        if (!grid.has(key)) grid.set(key,[]);
        grid.get(key).push(segment);
      }
    }
  });
  function status(x,y,ux,uy) {
    let nearest = 12, level;
    for (const s of grid.get(cell(x)+':'+cell(y)) || []) {
      if ((s.dx*ux+s.dy*uy)/s.length < .94) continue;
      const ax=x-s.x, ay=y-s.y;
      const t=Math.max(0,Math.min(1,(ax*s.dx+ay*s.dy)/(s.length*s.length)));
      const gap=Math.hypot(ax-t*s.dx,ay-t*s.dy);
      if (gap<nearest) { nearest=gap; level=s.level; }
    }
    return level;
  }
  // Check both quarter points of each short section. Missing, opposing or
  // inconsistent samples break a run even if the next section is congested.
  const runs = [], stride = Math.max(25,route.distanceMeters/2500);
  let progress = 0, start, matched = false;
  function finish() {
    if (start !== undefined && progress-start>=150) runs.push({start,end:progress});
    start = undefined;
  }
  for (let i=1; i<route.coordinates.length; i++) {
    const [x,y]=project(route.coordinates[i-1]), [u,v]=project(route.coordinates[i]);
    const dx=u-x, dy=v-y, length=Math.hypot(dx,dy);
    if (!length) continue;
    const count=Math.ceil(length/stride);
    const at = t => status(x+dx*t/count,y+dy*t/count,dx/length,dy/length);
    for (let j=0; j<count; j++) {
      const first=at(j+.25), level=first===at(j+.75) ? first : undefined;
      if (level!==undefined) matched=true;
      if (level===2 || level===4) {
        if (start===undefined) start=progress;
      } else finish();
      progress += length/count;
    }
  }
  finish();
  if (!matched) return null;
  let through = -Infinity, last = -Infinity;
  return {runs, next(progress,turnAt,now=Date.now()) {
    if (now<receivedAt || now-receivedAt>180000 || now-last<60000) return null;
    const run=runs.find(r=>r.start>through+100 && r.start-progress>=120 && r.start-progress<=700
      && r.start<(turnAt ?? Infinity)-30);
    if (!run) return null;
    through=run.end;
    last=now;
    return Math.round((run.start-progress)/50)*50;
  }};
}

async function queryTraffic(route) {
  const {miniProgramKey:key} = require('../place-service.config');
  if (!key) throw Error('未配置小程序腾讯地图 Key。');
  const replay = createRouteReplay(route.coordinates);
  if (!replay) throw Error('路线数据不完整。');
  const pair = p => p.latitude.toFixed(6)+','+p.longitude.toFixed(6);
  const step = Math.max(350,replay.length/25);
  const waypoints = [];
  for (let i=1; i<=24 && i*step<replay.length; i++) waypoints.push(pair(replay.pointAt(i*step)));
  const data = {key, from:pair(route.coordinates[0]), to:pair(route.coordinates[route.coordinates.length-1]), get_speed:1};
  if (waypoints.length) data.waypoints = waypoints.join(';');
  const response = await call('request',{url:'https://apis.map.qq.com/ws/direction/v1/driving/',data,timeout:9000});
  if (response.statusCode!==200 || response.data?.status!==0) throw Error('腾讯路况暂不可用，请检查接口授权。');
  return matchTraffic(route,response.data.result?.routes?.[0]);
}

module.exports = {matchTraffic,queryTraffic};
