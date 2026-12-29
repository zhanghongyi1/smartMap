const {chooseClips} = require('../../../utils/spoken-guidance');
const pack = require('../../../guide-voice/index');

module.exports = {
  repeatGuidance() {
    const cue = this.latestPrompt;
    if (!this.data.navigating || !this.data.voice || this.data.replanning || this.data.arrived ||
        this.data.offRoute || !this.data.guidance || !cue ||
        (this.data.mode === 'simulation' && !this.data.simulationRunning)) return;
    this.speak(cue.name, {...cue.plan,voiceRate:this.data.voiceRate}, true);
  },
  initializeVoice() {
    this.setData({
      voice:wx.getStorageSync?.('smartmap.voice') !== false,
      alertsOnly:wx.getStorageSync?.('smartmap.alertsOnly') === true,
      reminders:wx.getStorageSync?.('smartmap.reminders') !== false,
      voiceRate:wx.getStorageSync?.('smartmap.voiceRate') || 1,
    });
    this.audio = wx.createInnerAudioContext();
    this.audio.obeyMuteSwitch = true;
    this.audio.onError(() => {
      const retry = this.voiceRun?.fallback;
      this.stopVoice();
      if (retry) this.speak(retry);
      else this.setData({status:'音频播放失败，请查看文字引导并检查音量。'});
    });
  },
  setSoundMode(event) {
    const mode = Number(event.detail.value);
    if (![0,1,2].includes(mode)) return;
    this.stopVoice();
    const voice = mode !== 2, alertsOnly = mode === 1;
    this.setData({voice,alertsOnly});
    try {
      wx.setStorageSync?.('smartmap.voice',voice);
      wx.setStorageSync?.('smartmap.alertsOnly',alertsOnly);
    } catch (_) { wx.showToast({title:'本次已生效，无法保存语音设置',icon:'none'}); }
  },
  toggleReminders() {
    const reminders = !this.data.reminders;
    this.setData({reminders});
    wx.setStorageSync?.('smartmap.reminders',reminders);
  },
  toggleVoice() {
    const voice = !this.data.voice;
    this.setData({voice}, () => {
      if (voice) this.speak('start');
      else this.stopVoice();
    });
    try {
      wx.setStorageSync('smartmap.voice', voice);
    } catch (error) {
      wx.showToast({title:'本次已生效，无法保存语音设置', icon:'none'});
    }
  },
  setVoiceRate(event) {
    const voiceRate = [0.8, 1, 1.2][Number(event.detail.value)];
    if (!voiceRate) return;
    this.setData({voiceRate});
    wx.setStorageSync?.('smartmap.voiceRate', voiceRate);
    this.speak('start');
  },
  stopVoice() {
    const run = this.voiceRun;
    this.voiceRun = null;
    run?.onSequenceInterrupted?.();
    if (run?.ended) this.audio?.offEnded?.(run.ended);
    this.audio?.stop();
  },
  speak(name, plan, manual = false) {
    const alert = ['outside','offroute','reroute','arrived','congestion'].includes(name);
    if (!this.data.voice || !this.audio || (this.data.alertsOnly && !alert && !manual)) {
      plan?.onSequenceInterrupted?.();
      return;
    }
    const audio = this.audio;
    const clips = audio.onEnded && audio.offEnded ? chooseClips(plan, pack) : [];
    const sequence = plan?.onSequenceInterrupted;
    const joined = sequence && clips.includes(plan.sequence[0]);
    if (sequence && !joined) sequence();
    const fallback = plan?.notice || plan?.stage === 'previous' || /^(now-)?(stay-side|through|roundabout-exit)$/.test(name) ? null : name;
    if (plan?.now && this.voiceRun && !this.voiceRun.notice && this.voiceRun.at === plan.at && !this.voiceRun.actionFinished) {
      // Finish the current action, but drop road/lane details that are now too late.
      const current = this.voiceRun;
      if (current.actionStarted) {
        if (joined) sequence();
        current.endAfterAction = true;
        return;
      }
    }
    this.stopVoice();
    const play = src => {
      audio.src = src;
      audio.playbackRate = this.data.voiceRate;
      audio.play();
    };
    if (!clips.length) {
      if (fallback) play('/audio/' + fallback + '.m4a');
      return;
    }
    const run = this.voiceRun = {at:plan.at, notice:plan.notice, fallback, index:0,
      onSequenceInterrupted:joined ? sequence : null};
    const next = () => {
      if (run !== this.voiceRun || !this.data.voice) return;
      const clip = clips[run.index++];
      if (clip === plan.primary[0]) run.actionStarted = true;
      play('/guide-voice/' + clip + '.m4a');
    };
    run.ended = () => {
      if (run !== this.voiceRun) return;
      if (run.actionStarted) {
        run.actionFinished = true;
        run.fallback = null;
      }
      if (run.index >= clips.length || run.endAfterAction) {
        audio.offEnded(run.ended);
        this.voiceRun = null;
      } else next();
    };
    audio.onEnded(run.ended);
    next();
  },
};
