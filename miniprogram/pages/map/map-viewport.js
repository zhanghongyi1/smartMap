const { createRouteReplay } = require('../../engine/route-planner');

const { uprightMarkers, vehicleMarker, normalizeRotation } = require('./route-overlays');

const driverZoom = 17.5;

module.exports = {
  updateControlInsets() {
    const info = wx.getWindowInfo?.();
    const reportedStatusHeight = info?.statusBarHeight;
    const statusHeight = Number.isFinite(reportedStatusHeight) ? Math.max(0, reportedStatusHeight) : 20;
    const capsule = wx.getMenuButtonBoundingClientRect?.();
    const capsuleBottom = capsule?.bottom || (capsule?.top + capsule?.height);
    const controlsTop = Math.ceil(Math.max(statusHeight + 44, Number.isFinite(capsuleBottom) ? capsuleBottom : 0)) + 8;
    // Share only the first row with the native menu. Reserve its full width
    // including the gap, and place all maneuver content below its bottom.
    const measured = Number.isFinite(capsuleBottom) && capsuleBottom > statusHeight &&
      capsuleBottom <= statusHeight + 90 && capsule?.left >= 175 && info?.windowWidth > capsule.left;
    const guidanceTop = measured ? Math.ceil(statusHeight)+3
      : Math.ceil(capsuleBottom > statusHeight ? capsuleBottom : statusHeight+44)+3;
    const guidanceRight = measured ? Math.ceil(info.windowWidth - capsule.left) : 0;
    const guidanceRow = measured ? Math.max(23,Math.ceil(capsuleBottom - guidanceTop)) : 0;
    if (controlsTop !== this.data.controlsTop || guidanceTop !== this.data.guidanceTop ||
        guidanceRight !== this.data.guidanceRight || guidanceRow !== this.data.guidanceRow) {
      this.setData({controlsTop,guidanceTop,guidanceRight,guidanceRow});
    }
  },
  toggleTraffic() {
    const traffic = !this.data.traffic;
    this.setData({traffic});
    wx.setStorageSync?.('smartmap.traffic', traffic);
  },
  setCameraOffset(driving, recenter = false, onPositioned, previewRoute) {
    const map = wx.createMapContext?.('routeMap', this);
    const token = this.cameraOffsetToken = {};
    const isCurrent = () => this.cameraOffsetToken === token && !this.unloaded && (!driving || (
      !this.data.sheet && (previewRoute
        ? this.activeRoute === previewRoute && this.data.driverView && !this.data.navigating && !this.starting
        : this.data.following)
    ));
    const setAnchor = anchor => {
      if (!isCurrent()) return;
      if (this.data.vehicleAnchor !== anchor) this.setData({vehicleAnchor:anchor});
      const centerOnVehicle = () => {
        const position = this.navigationPosition;
        // The simulator supports the bound center, but rejects moveToLocation.
        if (recenter && isCurrent() && position && map?.moveToLocation && !this.devtools) {
          map.moveToLocation(onPositioned ? {...position, complete:onPositioned} : position);
          return;
        }
        onPositioned?.();
      };
      if (map?.setCenterOffset) {
        map.setCenterOffset({offset:[0.5, anchor / 100], success:centerOnVehicle, fail:() => {
          if (!isCurrent()) return;
          this.setData({vehicleAnchor:50});
          centerOnVehicle();
        }});
      } else {
        centerOnVehicle();
      }
    };
    if (driving && map?.setCenterOffset) {
      this.getMapLayout((viewport, header, footer) => {
        if (previewRoute && viewport?.height > 0 && footer?.top > header?.bottom) {
          // Keep the vehicle at 72% of the visible road between the floating controls.
          const gap = footer.top - header.bottom;
          const y = header.bottom + Math.max(gap / 2, Math.min(gap * 0.72, gap - 30));
          return setAnchor(Math.round((y - viewport.top) / viewport.height * 100));
        }
        const available = viewport?.height > 0 && Number.isFinite(footer?.top)
          ? (footer.top - viewport.top - 30) / viewport.height * 100 : 72;
        setAnchor(Math.round(Math.max(50, Math.min(72, available))));
      });
    } else {
      setAnchor(50);
    }
    return map;
  },
  getMapLayout(callback) {
    const query = wx.createSelectorQuery?.();
    if (!query) {
      callback();
      return;
    }
    query.select('.map-viewport').boundingClientRect();
    query.select(this.data.navigating ? '.navigation-guidance' : '.header').boundingClientRect();
    query.select('.preview-bottom').boundingClientRect();
    query.exec(([viewport, header, footer]) => callback(viewport, header, footer));
  },
  departureView() {
    // Keep the planned road facing up while waiting for a reliable GPS heading.
    const points = this.activeRoute?.coordinates;
    const bearing = points && createRouteReplay(points)?.viewBearingAt(0);
    const mapRotation = Number.isFinite(bearing) ? normalizeRotation(-bearing) : 0;
    return {driverView:false, zoom:16, mapRotation, markers:uprightMarkers(this.routeMarkers || [], mapRotation)};
  },
  showDriverPreview() {
    const route = this.activeRoute;
    if (!route || this.data.navigating || this.starting || this.unloaded) return;
    const origin = this.selectedEndpoints?.origin || this.departure;
    const located = origin && origin === this.locatedOrigin;
    const replay = createRouteReplay(route.coordinates);
    const bearing = replay?.viewBearingAt(0);
    if (!Number.isFinite(bearing)) return this.fitRoute();
    const rotation = normalizeRotation(-bearing);
    if (origin && (located || this.data.originGap)) {
      const start = route.coordinates[0];
      const selected = located ? vehicleMarker(origin) : {
        ...vehicleMarker(origin),id:4,label:{content:'所选起点'},
      };
      const markers = [...(this.routeMarkers || []).filter(m=>m.id!==1 || this.data.originGap),selected];
      this.setData({overview:false,driverView:false,mapRotation:rotation,vehicleAnchor:50,
        markers:uprightMarkers(markers,rotation),zoom:16,latitude:origin.latitude,longitude:origin.longitude,
        mapInstanceKey:this.data.mapInstanceKey+1},()=>{
        if (this.activeRoute!==route || this.data.navigating || this.unloaded) return;
        const map=this.setCameraOffset(false);
        if (this.data.originGap) this.getMapLayout((viewport,header,footer)=>{
          if (this.activeRoute!==route || this.data.navigating || this.data.overview || this.unloaded) return;
          const bottom=viewport && footer ? Math.max(50,viewport.bottom-footer.top+28) : 230;
          map?.includePoints?.({points:[{latitude:origin.latitude,longitude:origin.longitude},start],
            padding:[120,50,bottom,50]});
        });
      });
      return;
    }
    this.cameraOffsetToken = null;
    // The native map can retain the camera set by includePoints when its bound center has not changed.
    const start = replay.pointAt(0);
    const signs = (this.routeMarkers || []).filter(marker => marker.id !== 1);
    this.setData({overview:false, vehicleAnchor:50,
      markers:[...uprightMarkers(signs, rotation), vehicleMarker(start, bearing)],
      mapInstanceKey:this.data.mapInstanceKey + 1,
      ...this.driverViewAt(rotation), ...start,
    }, () => {
      if (this.activeRoute === route && this.data.driverView && !this.data.sheet && !this.data.navigating && !this.starting && !this.unloaded) {
        this.setCameraOffset(true, false, undefined, route);
      }
    });
  },
  fitRoute() {
    const route = this.activeRoute;
    if (!route) return;
    this.cameraOffsetToken = null;
    const canFit = () => this.activeRoute === route && this.data.overview && !this.data.following && !this.data.sheet && !this.unloaded;
    const fit = () => {
      if (!canFit()) return;
      const map = this.setCameraOffset(false);
      this.getMapLayout((viewport, header, footer) => {
        if (!canFit()) return;
        const top = viewport && header ? Math.max(42, Math.ceil(header.bottom - viewport.top) + 12) : 42;
        const bottom = viewport && footer ? Math.max(42, Math.ceil(viewport.bottom - footer.top) + 12) : 42;
        map?.includePoints({points:route.coordinates,padding:[top,30,bottom,30]});
      });
    };
    this.setData({following:false, overview:true, driverView:false, zoom:16, mapRotation:0,
      markers:(this.data.navigating || this.starting) ? this.navigationMarkers(true, 0) : this.routeMarkers,
    }, fit);
  },
  onMapRegionChange(event) {
    const cause = event.detail?.causedBy ?? event.causedBy;
    if (cause === 'update' && this.turnTimer != null && (event.type === 'end' || event.detail?.type === 'end') &&
        Math.abs(event.detail?.rotate - this.data.mapRotation) < 0.1) this.finishCameraTurn();
    if (!['gesture', 'drag', 'scale'].includes(cause)) return;
    // A pinch can start as a generic gesture. Wait for its actual end cause.
    if (this.data.driverView && (cause === 'scale' || event.type === 'begin' || event.detail?.type === 'begin')) return;
    const rotation = normalizeRotation(event.detail?.rotate ?? this.data.mapRotation ?? 0);
    if (!this.activeRoute) {
      if (rotation !== (this.data.mapRotation ?? 0)) this.setData({mapRotation:rotation});
      return;
    }
    // A straight drag also detaches the preview, even if the angle is unchanged.
    if (rotation === this.data.mapRotation && (cause === 'scale' || (!this.data.following && !this.data.driverView))) return;
    let markers;
    if (this.data.navigating) {
      markers = this.navigationMarkers(this.data.overview, rotation);
    } else {
      const vehicle = this.data.markers.find(marker => marker.id === 3 || marker.id === 4);
      const signs = vehicle && !this.data.originGap ? this.routeMarkers.filter(marker => marker.id !== 1) : this.routeMarkers;
      markers = uprightMarkers(signs, rotation);
      if (vehicle) markers = [...markers, vehicle];
    }
    this.setData({following:false, driverView:false, mapRotation:rotation, markers});
  },
  resumeFollowing() {
    if ((!this.data.navigating && !this.starting) || this.data.following) return;
    const mapRotation = this.vehicleBearing == null ? 0 : normalizeRotation(-this.vehicleBearing);
    this.followCenter = this.navigationPosition;
    const driverView = Number.isFinite(this.vehicleBearing) && !!this.navigationPosition;
    this.setData({
      following:true, overview:false, driverView, mapRotation,
      ...(this.devtools ? {mapInstanceKey:this.data.mapInstanceKey + 1} : {}),
      ...(this.navigationPosition ? {zoom:driverZoom} : {}),
      ...this.navigationPosition, markers:this.navigationMarkers(false, mapRotation),
    }, () => {
      if (this.navigationPosition && this.data.following && !this.unloaded) this.setCameraOffset(true, true);
    });
  },
  driverViewAt(mapRotation) {
    return {driverView:true, zoom:driverZoom, mapRotation};
  },
};
