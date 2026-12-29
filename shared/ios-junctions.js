// iOS presentation only. Read the verified directed path; never alter its topology,
// costs or legal exits. Distances are measured at nodes, as in the shared router.
const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1F]/g,' ').trim() : '';
const ramp = e => /^(motorway|trunk)_link$/.test(e.highway);
const express = e => /^(motorway|trunk)$/.test(e.highway) && !/辅路/.test(e.name);
const elevated = e => !ramp(e) && !e.tunnel && (e.viaduct || /高架/.test(e.name));
const freeway = e => express(e) && (/高速/.test(e.name) ||
  (e.highway==='motorway' && /^(?:G\d{1,2}|G\d{4}|S\d{1,3})$/i.test(e.ref)));
const isCircle = e => e.roundabout;
const numbered = value => /^[A-Z]?\d{1,4}[A-Z]?$/i.test(value) ? value : '';
const distance = (a,b) => 111195*Math.hypot(b.latitude-a.latitude,
  (b.longitude-a.longitude)*Math.cos(b.latitude*Math.PI/180));

function createJunctionIndex() {
  const ways = new Map(), exits = new Map();
  function collect(elements) {
    for (const {type,id,tags,nodes} of elements) {
      if (!tags) continue;
      if (type==='node' && tags.highway==='motorway_junction') {
        exits.set(String(id),numbered(clean(tags.ref)));
      }
      if (type!=='way' || !tags.highway) continue;
      if (!/^(motorway|trunk|primary|secondary|tertiary)(_link)?$/.test(tags.highway) &&
          tags.junction!=='roundabout' && tags.bridge!=='viaduct' && !/高架/.test(tags.name)) continue;
      // Retain only the metadata needed after the path is chosen.
      ways.set(String(id),{highway:tags.highway, roundabout:tags.junction==='roundabout',
        ref:clean(tags.ref).split(';')[0], viaduct:tags.bridge==='viaduct',
        tunnel:!!tags.tunnel && tags.tunnel!=='no', exit:numbered(clean(tags['junction:ref'])),
        sign:clean(tags['destination:zh'] || tags.destination).split(';')[0],
        oneWay:['yes','true','1','-1'].includes(tags.oneway) || (tags.highway==='motorway' && !tags.oneway),
        forward:clean(tags['destination:forward']), backward:clean(tags['destination:backward']),
        nodes:tags['destination:forward'] || tags['destination:backward'] ? nodes : undefined});
    }
  }

  function steps({directedEdges, coordinates, roadNames=[], junctions=[], turns=[]}) {
    if (!directedEdges || directedEdges.length!==coordinates.length-1) return [];
    const edges = directedEdges.map((key,i)=>{
      const [id,from,to]=key.split(':');
      const tags=ways.get(id) || {};
      const start=tags.nodes?.indexOf(Number(from)), end=tags.nodes?.indexOf(Number(to));
      const directional = start>=0 && end>=0 && (start<end ? tags.forward : tags.backward);
      const sign = directional || (tags.oneWay ? tags.sign : '');
      return {...tags, from, to, name:clean(roadNames[i+1]), sign:clean(sign?.split(';')[0]).replace(/方向$/,'')};
    });
    const offsets=[0];
    for(let i=0;i<edges.length;i++) offsets.push(offsets[i]+distance(coordinates[i],coordinates[i+1]));
    const at = new Map();
    let index=0;
    for (const j of junctions) {
      while (index<edges.length && offsets[index]<j.distance-0.01) index++;
      if (Math.abs(offsets[index]-j.distance)<0.01) at.set(index,j);
    }
    const result=[];
    const transitions=turns.filter(t=>t.roadTransition || Number.isFinite(t.medianEnd));
    function add(i,kind,command,action,road='',toward='',extra={}) {
      // The shared engine owns compound turns, median crossings and road changes.
      if (transitions.some(t=>offsets[i]>=t.distance-22 &&
          offsets[i]<=Math.max(t.distance+22,(t.medianEnd || t.transitionEnd || 0)+1))) return;
      const j=at.get(i);
      const branch=j?.branches?.find(b=>b.selected);
      const side=kind==='merge' || kind.startsWith('circle') ? '' :
        j?.forkSide || (branch?.direction==='左转' ? 'left' : branch?.direction==='右转' ? 'right' : '');
      const flank = {left:'靠左',right:'靠右',middle:'走中间'}[side] || '';
      const prefix = kind==='fork' || kind.startsWith('circle') || kind==='merge' ? ''
        : !j?.forkSide && ['左转','右转'].includes(branch?.direction) ? branch.direction : flank;
      const instruction=prefix ? prefix+'，'+action : action;
      result.push({distance:offsets[i],kind,command,side,instruction,road,
        toward:toward && toward!==road ? toward : '',...extra});
    }
    for(let i=1;i<edges.length;i++) {
      const before=edges[i-1], after=edges[i], junction=at.get(i);
      if (before.to!==after.from) continue;
      if (!isCircle(before) && isCircle(after)) {
        let end=i+1, count=1, certain=true;
        while(end<edges.length && isCircle(edges[end])) {
          const branches=at.get(end)?.branches;
          if (branches?.length>=2) {
            if (branches.length!==2 || !branches.some(b=>b.selected)) certain=false;
            count++;
          }
          end++;
        }
        if (end===edges.length) continue;
        // If the ring is broken or the exit node has no confirmed alternative,
        // we cannot tell a numbered exit from a forced continuation.
        const outgoing=at.get(end)?.branches;
        certain = certain && outgoing?.length===2 && outgoing.some(b=>b.selected);
        const ordinal=certain ? '，第'+count+'个出口驶出' : '';
        add(i,'circleEnter','进入环岛','进入环岛'+ordinal,edges[end].name,'',
          {until:offsets[end],roundaboutExit:certain ? count : undefined});
        add(end,'circleExit','驶出环岛','驶出环岛',edges[end].name);
        i=end;
        continue;
      }
      if (isCircle(before) && !isCircle(after)) {
        add(i,'circleExit','驶出环岛','驶出环岛',after.name);
        continue;
      }
      if (isCircle(before) || isCircle(after)) continue;
      if (!ramp(before) && ramp(after)) {
        let end=i+1;
        // Do not borrow a destination beyond a second fork on the ramp.
        while(end<edges.length && ramp(edges[end]) && !(at.get(end)?.branches?.length>1)) end++;
        const target=edges[end];
        const rampEdges = edges.slice(i,end);
        const exit=rampEdges.find(e=>e.exit)?.exit || exits.get(after.from);
        const toward=rampEdges.find(e=>e.sign)?.sign;
        const road=target && !ramp(target) ? target.name || target.ref : '';
        const leaving = express(before) || elevated(before);
        let kind='ramp', action='驶入匝道';
        if (leaving) {
          kind='exit';
          action=exit ? '走'+exit+'号出口' : freeway(before) && target && !ramp(target) && !freeway(target)
            ? '驶出高速' : elevated(before) && target && !ramp(target) && !elevated(target)
            ? '下高架' : '走出口匝道';
        } else if (target && !ramp(target)) {
          if (freeway(target)) { kind='entrance'; action='上高速'; }
          else if (elevated(target)) { kind='up'; action='上高架'; }
          else if (express(target)) { kind='entrance'; action='上主路'; }
        }
        add(i,kind,'驶入匝道',action,road,toward, {exitNumber:leaving && exit || undefined});
        continue;
      }
      if (ramp(before) && !ramp(after)) {
        if (express(after) || elevated(after) || /辅路/.test(after.name)) {
          const command=/辅路/.test(after.name) ? '汇入辅路' : '汇入主路';
          add(i,'merge',command,command,after.name || after.ref);
        }
        continue;
      }
      if (!junction || junction.connection || !junction.branches.some(b=>b.selected)) continue;
      if (ramp(before) && ramp(after) && after.exit && junction.branches.length>1) {
        add(i,'exit','驶入匝道','走'+after.exit+'号出口','',after.sign,{exitNumber:after.exit});
        continue;
      }
      const side=junction.forkSide;
      if (!side || !junction.hasForwardBranch) continue;
      if (!ramp(after) && freeway(before)!==freeway(after) && !express(freeway(after) ? before : after)) {
        const entering=freeway(after);
        add(i,entering?'entrance':'exit','驶入匝道',entering?'上高速':'驶出高速',after.name,after.sign);
      } else if (elevated(before)!==elevated(after) && !ramp(after)) {
        const up=elevated(after);
        add(i,up?'up':'down','驶入匝道',up?'上高架':'下高架',after.name,after.sign);
      } else if (junction.fork || express(before) || ramp(before)) {
        const command={left:'走左侧分岔',middle:'走中间分岔',right:'走右侧分岔'}[side];
        if (command) add(i,'fork',command,command,after.name!==before.name ? after.name : '',after.sign);
      }
    }
    return result;
  }
  return {collect,steps};
}

module.exports={createJunctionIndex};
