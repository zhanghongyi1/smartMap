function call(name, options = {}) {
  return new Promise((resolve, reject) => wx[name]({ ...options, success: resolve, fail: reject }));
}
async function locationPermission() {
  if (!wx.requirePrivacyAuthorize) throw Error('请升级微信后使用定位，仍可手填坐标规划。');
  await call('requirePrivacyAuthorize');
  const { authSetting } = await call('getSetting');
  if (authSetting['scope.userLocation'] === false) {
    throw Error('定位权限已关闭，请点击“权限设置”手动开启，或手填坐标。');
  }
  await call('authorize', { scope: 'scope.userLocation' });
}
module.exports = { call, locationPermission };
