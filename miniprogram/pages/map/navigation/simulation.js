const { createSimulation } = require('../../../utils/navigation');

module.exports = {
  startSimulation() {
    if (this.starting || this.data.busy || this.data.navigating || this.replanToken || !this.activeRoute || !this.visible) return;
    try {
      this.simulation = createSimulation(this.activeRoute);
    } catch (error) {
      this.error(error);
      return;
    }
    this.simulationElapsed = 0;
    this.resetNavigationPose();
    this.playSimulation({
      mode:'simulation', navigating:true, following:true, overview:false, driverView:false,
      navigationFeedback:false,
    });
  },
  toggleSimulation() {
    if (this.data.mode !== 'simulation' || this.replanToken) return;
    if (this.data.simulationRunning) {
      this.pauseSimulation();
      return;
    }
    if (this.data.arrived) {
      this.simulation = createSimulation(this.activeRoute);
      this.simulationElapsed = 0;
      this.resetNavigationPose();
    }
    this.playSimulation();
  },
  playSimulation(initialView = {}) {
    if (!this.simulation || !this.visible) return;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    const playback = this.simulationPlayback = {};
    const currentFrame = () => this.simulation(this.simulationElapsed, 1, this.data.simulationRate, this.data.voiceRate);
    const frame = currentFrame();
    if (!this.simulationElapsed && !frame.audio) this.speak('start');
    this.updateNavigation(frame.position, frame, {
      initialView:{...initialView, simulationRunning:true, arrived:false},
      onRendered:() => {
        if (playback !== this.simulationPlayback || !this.data.simulationRunning || !this.visible || frame.arrived) return;
        let previous = Date.now();
        let lastPanel = previous;
        this.simulationTimer = setInterval(() => {
          if (playback !== this.simulationPlayback || !this.data.simulationRunning) return;
          const now = Date.now();
          this.simulationElapsed += Math.max(0, now - previous) * this.data.simulationRate;
          previous = now;
          const next = currentFrame();
          // Move the map in smaller steps without rebuilding the guidance cards every frame.
          const poseOnly = now - lastPanel < 500 && !next.audio && !next.arrived;
          if (!poseOnly) lastPanel = now;
          this.updateNavigation(next.position, next, {poseOnly});
        }, 100);
      },
    });
  },
  pauseSimulation() {
    this.simulationPlayback = null;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    this.stopVoice();
    this.setData({simulationRunning:false, speedLabel:'0'});
  },
  setSimulationRate(event) {
    const rate = [1, 5, 15][Number(event.detail.value)];
    if (rate && rate !== this.data.simulationRate) {
      if (this.data.mode === 'simulation') this.stopVoice();
      this.setData({simulationRate:rate});
    }
  },
};
