const { meters } = require('../../../utils/navigation');
const { uprightMarkers, vehicleMarker, normalizeRotation } = require('../route-overlays');
const directionSymbols = {
  左转:'turn-left', 右转:'turn-right', 走右转专用道:'turn-right', 掉头:'turn-back', 调头:'turn-back', 进入环岛:'turn-circle', 驶出环岛:'turn-circle',
  偏左转:'slight-left', 靠左:'slight-left', 走左侧分岔:'slight-left',
  偏右转:'slight-right', 靠右:'slight-right', 走右侧分岔:'slight-right',
  左后转:'back-left', 右后转:'back-right', 向左并道:'merge-left', 向右并道:'merge-right',
  驶入匝道:'turn-sign', 匝道:'turn-sign', 汇入主路:'turn-sign', 汇入辅路:'turn-sign', 驶入辅路:'turn-sign', 驶入主路:'turn-sign',
};
const directionSymbol = direction => directionSymbols[direction] || 'turn-up';

// Lane count alone says nothing about allowed turns. Only explicit arrows
// can earn a recommendation. Never present a branch as a numbered lane.
function laneCard(cue) {
  if (cue.arrived || cue.offRoute || cue.waitingForMatch) return {lanes:[],recommended:''};
  const marked = cue.lanes || [];
  const junction = marked.length || cue.laneCount;
  const count = junction ? cue.laneCount ?? marked.length : cue.currentLaneCount;
  if (!Number.isInteger(count) || count < 1 || count > 10 || (marked.length && marked.length !== count)) {
    return {lanes:[],recommended:''};
  }
  const lanes = Array.from({length:count}, (_,i) => {
    const directions = (marked[i]?.directions || []).filter(d => d && d !== '方向未知');
    return {number:i+1, selected:!!marked[i]?.selected && directions.length > 0,
      arrows:directions.length ? directions.map(directionSymbol) : ['turn-none']};
  });
  const recommended = lanes.filter(lane => lane.selected).map(lane => lane.number).join('、');
  const summary = '同向 ' + count + ' 条车道';
  const caption = !junction ? '当前路段 · ' + summary : recommended ? '建议走左起第 ' + recommended + ' 车道'
    : marked.some(lane => lane.directions?.length) ? '未标注推荐车道' : summary + ' · 转向未标注';
  return {lanes, recommended, caption, laneText:cue.laneText || caption};
}

module.exports = {
  visibleNavigationLandmarks(overview) {
    const fullRoute = this.routeMarkers || [];
    if (!overview && Number.isFinite(this.navigationProgress)) {
      const start = Math.floor(this.navigationProgress / 40) * 40;
      if (this.markerWindow?.start !== start) {
        this.markerWindow = {start, markers:fullRoute.filter(marker =>
          marker.id !== 1 && (marker.distance === undefined || (marker.distance >= start && marker.distance <= start + 650)))};
      }
      return this.markerWindow.markers;
    }
    return fullRoute;
  },
  navigationMarkers(overview = this.data.overview, rotation = this.data.mapRotation) {
    const landmarks = this.visibleNavigationLandmarks(overview);
    const vehicle = vehicleMarker(this.navigationPosition, this.vehicleBearing);
    this.renderedLandmarks = landmarks;
    this.renderedVehicle = vehicle;
    const signs = uprightMarkers(landmarks, rotation);
    return vehicle ? [...signs, vehicle] : signs;
  },
  navigationMarkerPatch(rotation = this.data.mapRotation) {
    const landmarks = this.visibleNavigationLandmarks(this.data.overview);
    const previous = this.renderedVehicle;
    const vehicle = vehicleMarker(this.navigationPosition, this.vehicleBearing);
    if (landmarks !== this.renderedLandmarks || !!previous !== !!vehicle) {
      return {markers:this.navigationMarkers(this.data.overview, rotation)};
    }
    const patch = {};
    if (rotation !== this.data.mapRotation) {
      landmarks.forEach((_, index) => { patch[`markers[${index}].rotate`] = normalizeRotation(-rotation); });
    }
    if (vehicle && (vehicle.latitude !== previous.latitude || vehicle.longitude !== previous.longitude
        || vehicle.rotate !== previous.rotate || vehicle.iconPath !== previous.iconPath)) {
      this.renderedVehicle = vehicle;
      patch[`markers[${landmarks.length}]`] = vehicle;
    }
    return patch;
  },
  finishCameraTurn() {
    clearTimeout(this.turnTimer);
    this.turnTimer = null;
    if (!this.data.following || !this.data.driverView || this.unloaded ||
        !this.navigationPosition || this.followCenter === this.navigationPosition) return;
    this.followCenter = this.navigationPosition;
    this.setData(this.followCenter);
  },
  resetNavigationPose() {
    clearTimeout(this.turnTimer);
    this.turnTimer = null;
    this.lastReminder = null;
    this.endReminder = false;
    this.lastCrossing = undefined;
    this.trafficWarningUntil = 0;
    this.navigationPosition = null;
    this.navigationProgress = null;
    this.vehicleBearing = null;
    this.followCenter = null;
    this.renderedLandmarks = null;
    this.renderedVehicle = null;
  },
  followNavigationPosition(position, cue, view) {
    const {latitude, longitude} = cue.position || position;
    const target = {latitude, longitude};
    const displacement = this.navigationPosition ? meters(target, this.navigationPosition) : Infinity;
    const simulation = view.mode === 'simulation';
    const lowSpeed = !Number.isFinite(position.speed) || position.speed < 2;
    const rawFix = cue.offRoute || cue.waitingForMatch;
    const accuracy = position.accuracy || 0;
    const minimumMovement = lowSpeed && rawFix ? Math.max(5, Math.min(15, accuracy))
      : lowSpeed ? Math.max(1.5, Math.min(5, accuracy / 4)) : 1.5;
    const bearing = rawFix && lowSpeed ? null : cue.offRoute ? position.heading : cue.bearing;
    const heading = Number.isFinite(bearing) ? normalizeRotation(bearing) : null;
    if (cue.awaitingDeparture) this.vehicleBearing=null;
    // Cross the corner in the same frame as the heading change, even at low speed.
    const corner = !rawFix && heading != null && this.vehicleBearing != null
      && Math.abs((heading - this.vehicleBearing + 540) % 360 - 180) >= 30;
    const moved = (view.awaitingDeparture && !cue.awaitingDeparture) || (simulation ? displacement > 0 : displacement >= minimumMovement) || cue.arrived || corner;
    if (moved) this.navigationPosition = target;
    if (heading != null && (moved || this.vehicleBearing == null)) {
      this.vehicleBearing = heading;
    }
    if (!view.following) return {};
    const patch = {};
    if (this.vehicleBearing != null) {
      const mapRotation = normalizeRotation(-this.vehicleBearing);
      if (!view.driverView) Object.assign(patch, this.driverViewAt(mapRotation));
      // Match the route exactly. Only filter small changes in raw GPS heading.
      else if (mapRotation !== view.mapRotation && (cue.position ||
          Math.abs((mapRotation - view.mapRotation + 540) % 360 - 180) >= 3)) patch.mapRotation = mapRotation;
    }
    // Frequent center updates can cancel a native rotation halfway through.
    // Send the corner immediately, then keep the newest fix until rotation ends.
    if (this.followCenter !== this.navigationPosition && (this.turnTimer == null || patch.mapRotation != null || cue.arrived)) {
      this.followCenter = this.navigationPosition;
      Object.assign(patch, this.followCenter);
    }
    return patch;
  },
  updateNavigation(position, cue, {initialView, onRendered, poseOnly} = {}) {
    const view = initialView ? {...this.data, ...initialView} : this.data;
    const mode = view.mode === 'simulation' ? '模拟导航' : '真实导航';
    if (this.voiceRun && (cue.turnAt !== this.voiceRun.at || cue.waitingForMatch || cue.offRoute || cue.arrived)) {
      this.stopVoice();
    }
    if (view.trafficWarning && (Date.now()>=this.trafficWarningUntil || cue.arrived || cue.offRoute)) {
      this.setData({trafficWarning:''});
    }
    this.navigationProgress = cue.progress;
    const camera = this.followNavigationPosition(position, cue, view);
    if (view.driverView && camera.mapRotation != null && !cue.arrived) {
      clearTimeout(this.turnTimer);
      // Some runtimes omit the regionchange end event.
      this.turnTimer = setTimeout(() => this.finishCameraTurn(), 550);
    }
    if (poseOnly && !camera.driverView) {
      const patch = {...camera, ...this.navigationMarkerPatch(camera.mapRotation)};
      if (Object.keys(patch).length) this.setData(patch);
      return;
    }
    const card = laneCard(cue);
    const ahead = cue.ahead;
    const crossing = ahead?.crossing;
    const signalContext = cue.signalMeters && cue.maneuver && Math.abs(cue.maneuver.meters-cue.signalMeters) <= 15;
    const guidance = {
      startGap:cue.startGap, ahead:ahead || null,
      replayable:!!cue.replay,
      crossing:crossing ? crossing.meters + ' 米 · ' + crossing.name + '直行' : '',
      signalAction:signalContext ? cue.maneuver.instruction : '',
      laneDistance:(cue.lanes?.length || cue.laneCount) && cue.junctionMeters && (!cue.maneuver || cue.junctionMeters < cue.maneuver.meters-22)
        ? cue.junctionMeters + '米处 · ' : '',
      then:cue.then && cue.maneuver?.meters <= 350 ? cue.then : null,
      laneAlert:cue.laneAlert || '', ...card, signalMeters:cue.signalMeters || 0,
      branches:(cue.branches || []).map((branch, index) => ({
        ...branch, id:index, arrow:directionSymbol(branch.direction),
      })),
      maneuver:cue.maneuver ? {
        ...cue.maneuver, arrow:directionSymbol(
          cue.step?.side === 'left' ? '靠左' : cue.step?.side === 'right' ? '靠右' : cue.maneuver.direction),
        distance:cue.maneuver.meters < 1000 ? String(cue.maneuver.meters)
          : String(Math.round(cue.maneuver.meters / 100) / 10),
        unit:cue.maneuver.meters < 1000 ? '米' : '公里',
      } : null,
    };
    const speed = view.mode === 'simulation' ? (cue.arrived || view.simulationRunning === false ? 0 : 50)
      : Number.isFinite(position.speed) && position.speed >= 0 ? Math.round(position.speed * 3.6) : '—';
    let trip = null;
    if (Number.isFinite(cue.progress)) {
      const eta = new Date(Date.now() + cue.remainingSeconds * 1000);
      trip = {
        percent:cue.arrived ? 100 : Math.max(0,Math.min(99, Math.floor(100 * cue.progress / Math.max(1, cue.length)))),
        distance:cue.remaining < 1000 ? `${Math.ceil(cue.remaining)} 米` : `${(cue.remaining / 1000).toFixed(1)} 公里`,
        minutes:Math.ceil(cue.remainingSeconds / 60),
        eta:cue.remainingSeconds > 0 ? `${eta.getHours()}:${String(eta.getMinutes()).padStart(2, '0')}` : '',
      };
    }
    this.setData({
      ...initialView, ...camera,
      ...(initialView ? {markers:this.navigationMarkers(view.overview, camera.mapRotation ?? view.mapRotation)} : this.navigationMarkerPatch(camera.mapRotation)),
      status:`${mode} · ${cue.text}`,
      awaitingDeparture:!!cue.awaitingDeparture,
      guidanceStatus:cue.arrived ? '已到达' : cue.offRoute ? '已偏航' : cue.waitingForMatch ? cue.text
        : view.mode === 'simulation' ? '继续直行' : '沿路线行驶',
      arrivalNotice:cue.arrived && this.activeRoute?.destinationGapMeters >= 80 ? cue.text : '',
      guidance,
      trip, speedLabel:String(speed), currentRoad:cue.currentRoad || '', offRoute:!!cue.offRoute,
    }, camera.driverView || onRendered ? () => {
      if (!camera.driverView || !this.data.following || !this.data.navigating) {
        onRendered?.();
        return;
      }
      if (!onRendered) {
        this.setCameraOffset(true, true);
        return;
      }
      // Some map runtimes do not acknowledge camera operations.
      let positioned = false;
      const finish = () => {
        if (positioned) return;
        positioned = true;
        clearTimeout(timeout);
        onRendered();
      };
      const timeout = setTimeout(finish, 350);
      this.setCameraOffset(true, true, finish);
    } : undefined);
    if (cue.arrived) {
      if (this.data.mode === 'simulation') this.pauseSimulation();
      else this.stopLocation();
      this.setData({arrived:true, navigationFeedback:true});
    }
    this.latestPrompt = cue.replay || null;
    if (cue.audio) {
      this.lastReminder = {time:Date.now(),progress:cue.progress};
      this.speak(cue.audio, cue.speech);
    } else if (!poseOnly) this.roadReminder(cue, position);
  },
  roadReminder(cue, position) {
    if (!Number.isFinite(cue.progress) || cue.offRoute || cue.waitingForMatch || cue.arrived ||
        cue.awaitingDeparture || cue.laneAlert || this.voiceRun || this.data.replanning ||
        cue.text === '正在确认路口位置') return;
    const now = Date.now();
    if (this.data.mode === 'live' && (!(position.accuracy > 0 && position.accuracy <= 30) || !Number.isFinite(position.timestamp) || Math.abs(now-position.timestamp)>3000)) return;
    const last = this.lastReminder;
    if (!last || cue.progress < last.progress ||
        (this.data.mode==='simulation' && this.data.simulationRate>1)) {
      this.lastReminder = {time:now,progress:cue.progress};
      return;
    }
    if (now-last.time < 9000 || cue.progress-last.progress < 65) return;
    const distance = this.routeTraffic?.next(cue.progress,cue.turnAt,now);
    const speed = this.data.mode==='live' ? Math.max(8,position.speed || 0) : 50/3.6;
    const lead = speed*7/(this.data.voiceRate || 1);
    let name, clip;
    if (distance) {
      name='congestion';
      this.setData({trafficWarning:'前方约 '+distance+' 米，路段拥堵'});
      this.trafficWarningUntil = now+8000;
    } else if (this.data.reminders && this.data.voice && !this.data.alertsOnly) {
      const cross = cue.ahead?.crossing;
      if (!cue.maneuver && !this.endReminder && cue.remaining<=220 && cue.remaining>Math.max(55,lead)) {
        this.endReminder=true;
        name='near-end';
      } else if (cross && now-last.time>=22000 && cross.meters>=lead && cross.meters<=Math.max(160,lead+35)
          && (cue.maneuver?.meters ?? cue.remaining)>lead+545 && cue.progress+cross.meters>(this.lastCrossing ?? -Infinity)+25) {
        this.lastCrossing=cue.progress+cross.meters;
        name='pass-straight';
        clip=name;
      }
    }
    if (!name) return;
    this.lastReminder={time:now,progress:cue.progress};
    this.speak(name,{notice:true,at:cue.turnAt,primary:[clip || 'do-'+name],prefix:[],then:[],
      now:true,budget:6,voiceRate:this.data.voiceRate || 1});
  },
};
