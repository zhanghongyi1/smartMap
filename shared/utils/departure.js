// Confirm motion before a live GPS fix may advance the route. Distance to a
// planned access point is descriptive only, never a path to cross the street.
const delta = (a,b) => Math.abs((a-b+540)%360-180);
function createDeparture(meters, planningHeading) {
  let samples=[], mismatch, retryAt=0;
  function observe(fix, now) {
    const {accuracy, speed, timestamp:time} = fix;
    const known = Number.isFinite(speed) && speed >= 0;
    if (accuracy>20 || now-time>3000 || time>now+1000 || (known && speed<2)) {
      samples=[]; mismatch=null;
      return null;
    }
    const last=samples[samples.length-1];
    if (last && (time-last.timestamp>5000 || meters(last,fix)>Math.max(25, (time-last.timestamp)*0.055+accuracy))) {
      samples=[]; mismatch=null;
    }
    samples=samples.filter(p=>time-p.timestamp<=12000);
    samples.push(fix);
    const first=samples[0], seconds=(time-first.timestamp)/1000;
    const distance=meters(first,fix);
    if (seconds<1 || distance<Math.max(8,Math.min(20,first.accuracy+accuracy)) || distance/seconds>55
        || (!known && (seconds<2 || distance/seconds<3))) return null;
    const track=(Math.atan2((fix.longitude-first.longitude)*Math.cos(fix.latitude*Math.PI/180),
      fix.latitude-first.latitude)*180/Math.PI+360)%360;
    const heading=planningHeading(fix);
    if (heading===undefined && distance/seconds<2) return null;
    if (heading!==undefined && delta(heading,track)>60) {
      samples=[fix]; mismatch=null;
      return null;
    }
    // A short rolling baseline lets a vehicle turn out of a parking aisle.
    if (seconds>=3) samples=samples.filter(p=>time-p.timestamp<=2000);
    return {...fix,heading:heading??track,headingAccuracy:heading===undefined ? undefined : fix.headingAccuracy,
      speed:known?speed:distance/seconds};
  }
  function checkMismatch(motion) {
    if (!mismatch || delta(motion.heading,mismatch.heading)>45 ||
        motion.timestamp-mismatch.timestamp>10000) mismatch=motion;
    if (motion.timestamp<retryAt || motion.timestamp-mismatch.timestamp<3000 ||
        meters(motion,mismatch)<12) return false;
    retryAt=motion.timestamp+15000;
    mismatch=motion;
    return true;
  }
  return {observe,checkMismatch};
}
module.exports={createDeparture};
