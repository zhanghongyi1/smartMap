const { call } = require('../../../utils/permissions');
const localPlanner = require('../../../utils/local-planner');
const { createNavigation, createSimulation, usableFix, planningHeading, meters } = require('../../../utils/navigation');

const { createRouteReplay } = require('../../../engine/route-planner');

// An origin heading may be only a soft preference in the offline router.
// Do not replace the preview with a route against measured motion.
function matchesDeparture(route, fix, heading) {
  const points = route.alternatives?.[0]?.coordinates || route.coordinates;
  if (!points || points.length < 2) return false;
  const replay = createRouteReplay(points);
  const direction = replay.viewBearingAt(0);
  if (!Number.isFinite(direction) || Math.abs((direction - heading + 540) % 360 - 180) > 50) return false;
  // A snapped junction may be just behind the fix. Measure cross-track
  // distance on the first segment so a parallel lane cannot pass this test.
  const along = Math.min(20, meters(points[0],points[1]), meters(points[0],fix));
  return meters(fix,replay.pointAt(along)) <= Math.min(10,Math.max(5,fix.accuracy));
}

module.exports = {
  rerouteFromFix() {
    if (this.data.mode !== 'live' || this.data.arrived || this.data.outsideFence || !this.tripDestination) return;
    if (usableFix(this.latestFix)) this.replan(this.latestFix, this.tripDestination);
    else this.setData({status:'真实导航 · 等待可靠定位后重新规划。'});
  },
  async returnToOrigin() {
    if (!this.departure || this.returnTrip || this.replanToken || this.starting || this.data.busy || !this.activeRoute) return;
    if (this.data.mode === 'live' && !usableFix(this.latestFix)) {
      if (this.data.returnWaiting) {
        this.returnFixToken = null;
        this.setData({returnWaiting:false});
        return;
      }
      this.setData({returnWaiting:true});
      if (!this.data.arrived) return;
      const token = this.returnFixToken = {};
      try {
        const fix = await call('getLocation', {type:'gcj02'});
        if (this.returnFixToken !== token) return;
        if (!usableFix(fix)) throw Error('定位信号较弱，请稍后重试返航。');
        await this.replan({...fix, timestamp:Date.now()}, this.departure, true);
      } catch (error) {
        if (this.returnFixToken === token) this.setData({replanError:error.message || error.errMsg || '获取返航起点失败。'});
      } finally {
        if (this.returnFixToken === token) {
          this.returnFixToken = null;
          this.setData({returnWaiting:false});
        }
      }
      return;
    }
    // A POI may span several streets. After arrival the simulated vehicle
    // is at the reached road endpoint, not back at the POI centre.
    if (this.data.mode === 'simulation' && this.data.arrived) {
      const path = this.activeRoute.coordinates;
      const replay = createRouteReplay(path);
      const bearing = replay?.viewBearingAt(replay.length);
      const heading = Number.isFinite(bearing) ? (bearing + 360) % 360 : undefined;
      return this.replan(path[path.length - 1], this.departure, true, heading);
    }
    const from = this.data.mode === 'live' ? this.latestFix : this.tripDestination;
    if (from) return this.replan(from, this.departure, true);
  },
  async replan(from, to, returning = false, simulationHeading) {
    const preview = !this.data.navigating;
    if (!to || this.replanToken || (preview && (!returning || !this.data.hasRoute))) return;
    const token = this.replanToken = {};
    const live = this.data.mode === 'live';
    const wasRunning = this.data.simulationRunning;
    if (this.data.mode === 'simulation') this.pauseSimulation();
    if (live && returning) this.stopVoice();
    const origin = `${from.longitude},${from.latitude}`;
    const destination = `${to.longitude},${to.latitude}`;
    const originName = live ? '当前位置' : this.data.destination;
    this.setData({replanning:true, returnWaiting:false, replanError:'',
      status:returning ? '正在规划返航路线…' : '正在从当前位置重新规划避让路线…'});
    try {
      const originHeading = live ? planningHeading(from) : simulationHeading;
      const checkingStart = live && !returning && this.data.awaitingDeparture && Number.isFinite(originHeading);
      if (live && !returning && !checkingStart) this.speak('reroute');
      const route = await localPlanner.planRoute({origin, destination, originHeading});
      if (this.replanToken !== token) return;
      if (checkingStart) {
        if (!matchesDeparture(route, from, originHeading)) {
          this.setData({status:'真实导航 · 正在确认出发道路', guidanceStatus:'正在确认出发道路'});
          this.watchForFix();
          return;
        }
        this.speak('reroute');
      }
      if (live && !this.locationRequested && !await this.activateLocation(() => this.replanToken === token)) return;
      this.returnTrip ||= returning;
      this.tripDestination = to;
      this.plannedLiveOrigin = live ? from : null;
      this.selectedEndpoints = {origin:from, destination:to};
      this.resetNavigationPose();
      this.setData({origin:originName, destination:to.name, trip:null, offRoute:false, arrived:false});
      this.applyRoute(route, origin, destination);
      if (preview) return;
      if (live) {
        const confirmDeparture = returning || this.data.awaitingDeparture;
        if (confirmDeparture) {
          this.latestPrompt=null;
          this.setCameraOffset(false);
          this.setData({awaitingDeparture:true,...this.departureView()});
        }
        this.navigate = createNavigation(this.activeRoute,{confirmDeparture, live:true});
        const cue = this.navigate(from, this.data.voiceRate);
        if (cue) this.updateNavigation(from, cue);
        else if (confirmDeparture) this.setData({awaitingDeparture:true, guidance:null,
          status:'真实导航 · 等待可靠定位…', currentRoad:''});
        if (!this.data.arrived) this.watchForFix();
        if (this.data.overview) this.fitRoute();
      } else {
        this.simulation = createSimulation(this.activeRoute);
        this.simulationElapsed = 0;
        const frame = createSimulation(this.activeRoute)(0, 1);
        this.updateNavigation(frame.position, {...frame, audio:undefined}, {initialView:{simulationRunning:false}});
        if (this.data.overview) this.fitRoute();
      }
    } catch (error) {
      if (this.replanToken !== token) return;
      this.setData({replanError:error.message || error.errMsg || '重新规划失败，请重试。',
        status:returning ? '返航路线规划失败' : '重新规划失败，可从当前位置重试'});
      if (wasRunning) this.playSimulation();
    } finally {
      if (this.replanToken === token) {
        this.replanToken = null;
        this.setData({replanning:false});
      }
    }
  },
};
