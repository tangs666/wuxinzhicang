// music.js — 旋律播放器（浏览器 Web Audio，不联网、不用 Key）。
// 没有音乐平台 Key，放不出原唱真音乐；每首歌放的是它的主旋律版，
// 四首歌各编了一段不同的旋律（调性、速度、节奏都不同），循环演奏。
// 点播放真的出声、点暂停就停、切歌换旋律、上一首/下一首在四首里循环、音量跟着调。
const MELODIES = {
  // 孤勇者：E 小调，坚定有力，四分音符为主，100 bpm
  '孤勇者': { tempo: 100, wave: 'triangle', notes: [[64, 1], [67, 1], [69, 1], [71, 1], [74, 1], [71, 1], [69, 1], [67, 1], [69, 1], [71, 1], [74, 1], [76, 1], [74, 1], [71, 1], [69, 0.5], [64, 1.5]] },
  // 向云端：C 大调，舒展上扬，长音多，84 bpm
  '向云端': { tempo: 84, wave: 'sine', notes: [[72, 1.5], [76, 1], [79, 1], [76, 1], [74, 1], [72, 1.5], [74, 1], [76, 1], [79, 1], [81, 1.5], [79, 1], [76, 1], [74, 1], [72, 1.5], [71, 1], [72, 2]] },
  // 小苹果：G 大调，轻快跳跃，全是八分音符，122 bpm
  '小苹果': { tempo: 122, wave: 'triangle', notes: [[67, 0.5], [67, 0.5], [71, 0.5], [71, 0.5], [74, 0.5], [71, 0.5], [67, 0.5], [62, 0.5], [67, 0.5], [67, 0.5], [71, 0.5], [74, 0.5], [76, 0.5], [74, 0.5], [71, 0.5], [67, 0.5]] },
  // 如果爱忘了：A 小调，缓慢抒情，长音为主，72 bpm
  '如果爱忘了': { tempo: 72, wave: 'sine', notes: [[69, 2], [72, 1], [76, 1], [74, 2], [71, 1], [69, 2], [67, 1], [64, 1], [67, 2], [69, 1], [71, 1], [72, 2], [71, 1], [69, 1], [67, 1], [64, 2]] },
};
const SONGS = ['孤勇者', '向云端', '小苹果', '如果爱忘了'];

let audioCtx = null, masterGain = null;
let currentSong = null, playing = false, volume = 50;
let loopTimer = null, activeSources = [];

function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
function ensureCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    audioCtx = new AC();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = (volume / 100) * 0.6;
    masterGain.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return true;
}
// 浏览器要求用户点一下之后才能出声：第一次点按就把 AudioContext 唤醒
document.addEventListener('pointerdown', () => { if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {}); });

function scheduleLoop(song, startAt) {
  const mel = MELODIES[song];
  if (!mel || !audioCtx) return 0;
  const beatSec = 60 / mel.tempo;
  let t = startAt;
  let totalBeats = 0;
  mel.notes.forEach(([midi, beats]) => {
    const dur = beats * beatSec;
    totalBeats += beats;
    // 主音 + 低八度柔和伴音，包络起音 0.03 秒、尾音自然衰减
    [[midi, mel.wave, 0.5], [midi - 12, 'sine', 0.12]].forEach(([m, wave, peak]) => {
      const osc = audioCtx.createOscillator();
      osc.type = wave;
      osc.frequency.value = midiToFreq(m);
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.03);
      g.gain.exponentialRampToValueAtTime(0.001, t + Math.max(0.08, dur * 0.95));
      osc.connect(g); g.connect(masterGain);
      osc.start(t); osc.stop(t + dur + 0.05);
      activeSources.push(osc);
    });
    t += dur;
  });
  return totalBeats * beatSec;
}

function play(song) {
  if (!MELODIES[song]) song = SONGS[0];
  stopSources();
  if (!ensureCtx()) return;
  currentSong = song;
  playing = true;
  const loop = () => {
    if (!playing || currentSong !== song) return;
    const len = scheduleLoop(song, audioCtx.currentTime + 0.05);
    loopTimer = setTimeout(loop, Math.max(200, len * 1000));
  };
  loop();
}
function stopSources() {
  clearTimeout(loopTimer); loopTimer = null;
  activeSources.forEach((o) => { try { o.stop(); } catch {} try { o.disconnect(); } catch {} });
  activeSources = [];
}
function pause() {
  playing = false;
  stopSources();
}
function setVolume(v) {
  volume = Math.max(0, Math.min(100, Number(v) || 0));
  if (masterGain && audioCtx) masterGain.gain.setTargetAtTime((volume / 100) * 0.6, audioCtx.currentTime, 0.05);
}

window.__melody = {
  play, pause, setVolume,
  get playing() { return playing; },
  get song() { return currentSong; },
  get ctxState() { return audioCtx ? audioCtx.state : 'none'; },
  get songs() { return SONGS.slice(); },
};
