// In-memory only. A plan uses a fixed snapshot, including all alternatives,
// worker retries and any wider tile corridor. No GPS fixes are persisted.
const observations = new Map();
const lifetime = 10 * 60 * 1000;
const capacity = 256;

function weightSnapshot(now = Date.now(), forecast = false) {
  const weights = {};
  for (const [key, sample] of observations) {
    const age = now - sample.time;
    if (age < 0 || age >= lifetime) observations.delete(key);
    else {
      const remainingMs = lifetime - age;
      const factor = 1 + (sample.factor - 1) * (remainingMs / lifetime);
      weights[key] = forecast ? {factor, remainingMs} : factor;
    }
  }
  return weights;
}

// Only the live GPS path creates this observer. Track consecutive, reliable
// progress away from maneuvers and lights. Map geometry can split a short
// continuous stretch into several edges before the observation matures.
function observeTravel(route, lengths) {
  const keys = route.directedEdges, base = route.baseSegmentSeconds;
  if (!keys || keys.length !== lengths.length - 1 || base?.length !== keys.length) return;
  const crossings = [...(route.trafficSignals || []), ...(route.junctions || []).map(j => j.distance),
    ...(route.turns || []).map(t => t.distance)];
  let run;
  const sameStretch = (from,to) => {
    if (from===to) return true;
    const name = route.roadNames?.[from+1];
    if (!name || to<from || crossings.some(at=>at>run.last && at<=lengths[to])) return false;
    for (let i=from+1;i<=to;i++) {
      if (route.roadNames[i+1]!==name || route.roadClasses?.[i+1]!==route.roadClasses?.[from+1]) return false;
      const speed = (lengths[i+1]-lengths[i])/base[i];
      if (!Number.isFinite(speed) || Math.abs(speed-run.free)>run.free*.05) return false;
    }
    return true;
  };
  return (match, fix, time, now) => {
    if (!match || !(fix.accuracy > 0 && fix.accuracy <= 15) || match.gap > 8 ||
        !Number.isFinite(fix.speed) || fix.speed < 2 || fix.speed > 55 ||
        !Number.isFinite(match.difference) || match.difference > 30 ||
        now - time > 3000 || time > now + 1000) {
      run = null;
      return;
    }
    const {index,distance} = match;
    const free = (lengths[index+1] - lengths[index]) / base[index];
    if (!Number.isFinite(free) || free <= 0 || distance < 25 || lengths[lengths.length-1]-distance < 25 ||
        crossings.some(at => Math.abs(at-distance) < 30)) {
      run = null;
      return;
    }
    if (!run || time-run.lastTime > 5000 || time <= run.lastTime || !sameStretch(run.index,index) ||
        distance <= run.last || distance-run.last > 8 + fix.speed*(time-run.lastTime)/500) {
      run = {first:index, free, start:distance, startTime:time, count:0, speed:0};
    }
    run.index = index;
    run.last = distance;
    run.lastTime = time;
    run.count++;
    run.speed += fix.speed;
    if (run.count < 4 || time-run.startTime < 10000 || distance-run.start < 25) return;
    const {first,start} = run;
    const measured = (distance-run.start)*1000/(time-run.startTime);
    const reported = run.speed/run.count;
    run = null;
    if (Math.abs(measured-reported) > Math.max(1, reported*.3)) return;
    const speed = Math.max(measured,reported);
    for (let i=first;i<=index;i++) {
      const covered = Math.min(distance,lengths[i+1]) - Math.max(start,lengths[i]);
      if (covered < Math.min(8, (lengths[i+1]-lengths[i])*.5)) continue;
      const key = keys[i], normal = (lengths[i+1]-lengths[i])/base[i];
      if (speed >= normal*.8) observations.delete(key);
      if (speed >= normal*.65) continue;
      observations.delete(key);
      observations.set(key, {factor:Math.min(3,normal/speed), time});
      if (observations.size > capacity) observations.delete(observations.keys().next().value);
    }
  };
}

module.exports = {observeTravel, weightSnapshot};
