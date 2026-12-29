// Only temporary extraction directories belong here. A previous run can exit before rmdir.
const pending = new Map();

async function withUnpackDirectory(dirPath, unpack) {
  const previous = pending.get(dirPath);
  const task = (async () => {
    if (previous) await previous.catch(() => {});
    const fs = wx.getFileSystemManager();
    const run = (method, options) => new Promise((success, fail) => fs[method]({...options, success, fail}));
    const directory = {dirPath, recursive:true};
    try {
      await run('mkdir', directory);
    } catch (error) {
      if (!/\b(?:already exists|EEXIST)\b/i.test(error?.errMsg || error?.message)) throw error;
      // Avoid mixing stale files with the new archive, including after a partial unzip.
      await run('rmdir', directory);
      await run('mkdir', directory);
    }
    try {
      return await unpack(run);
    } finally {
      try { await run('rmdir', directory); } catch (_) { /* Retry cleanup on next use. */ }
    }
  })();
  pending.set(dirPath, task);
  try {
    return await task;
  } finally {
    if (pending.get(dirPath) === task) pending.delete(dirPath);
  }
}

module.exports = {withUnpackDirectory};
