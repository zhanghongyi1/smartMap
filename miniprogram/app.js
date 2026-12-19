const {loadCameras} = require('./utils/cameras');

App({
  onLaunch() {
    // Planning retries a failed preload and waits for the full snapshot.
    loadCameras().catch(error => console.warn(error.message));
  },
});
