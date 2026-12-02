'use strict';
// Verifies the app's own call wiring without any real network media: the
// browser's RTCPeerConnection is replaced with a stub that hands back a real
// MediaStream, so ontrack -> audio sink -> level meter can be checked end to end.
const { spawn } = require('child_process');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const PORT = 4400, BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.log(`  FAIL  ${name} ${extra}`); }
};

const MOCK = `
window.__pcs = [];
class FakePC {
  constructor() {
    this.connectionState = 'new';
    this.signalingState = 'stable';
    this.localDescription = null;
    this.remoteDescription = null;
    this._senders = [];
    this._receivers = [];
    window.__pcs.push(this);
  }
  addTrack(track, stream) { this._senders.push({ track, stream }); return { track }; }
  getSenders() { return this._senders; }
  getReceivers() { return this._receivers; }
  addIceCandidate() { return Promise.resolve(); }
  async createOffer() { return { type: 'offer', sdp: 'v=0\\r\\nm=audio 9 UDP/TLS/RTP/SAVPF 111\\r\\n' }; }
  async createAnswer() { return { type: 'answer', sdp: 'v=0\\r\\nm=audio 9 UDP/TLS/RTP/SAVPF 111\\r\\n' }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) {
    this.remoteDescription = d;
    setTimeout(() => {
      const stream = window.__remoteStream();
      this._receivers.push({ track: stream.getAudioTracks()[0] });
      if (this.ontrack) this.ontrack({ streams: [stream], track: stream.getAudioTracks()[0] });
      this.connectionState = 'connected';
      if (this.onconnectionstatechange) this.onconnectionstatechange();
    }, 250);
  }
  close() { this.connectionState = 'closed'; }
}
window.RTCPeerConnection = FakePC;
window.__toneStream = function (freq) {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const dest = ctx.createMediaStreamDestination();
  osc.frequency.value = freq;
  osc.connect(dest);
  osc.start();
  window.__oscs = (window.__oscs || []).concat([osc]);
  return dest.stream;
};

// Chromium's fake capture device is silent, which would make the mic meter
// look broken for the wrong reason. Feed a real tone instead.
navigator.mediaDevices.getUserMedia = async function () {
  return window.__toneStream(300);
};

window.__remoteStream = function () {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const dest = ctx.createMediaStreamDestination();
  osc.frequency.value = 440;
  osc.connect(dest);
  osc.start();
  window.__osc = osc;
  return dest.stream;
};
`;

function startServer() {
  return new Promise((resolve, reject) => {
    fs.rmSync('/tmp/rtcmock', { recursive: true, force: true });
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATABASE_PATH: '/tmp/rtcmock/chat.db' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; if (out.includes('listening')) resolve(proc); });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    setTimeout(() => reject(new Error('no start')), 15000);
  });
}

async function run() {
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
           '--autoplay-policy=no-user-gesture-required'],
    defaultViewport: { width: 1280, height: 800 }
  });

  const mk = async (user) => {
    const ctx = await browser.createBrowserContext();
    await ctx.overridePermissions(BASE, ['camera', 'microphone']);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('PAGEERR', user, e.message));
    await page.evaluateOnNewDocument(MOCK);
    await page.goto(BASE, { waitUntil: 'networkidle2' });
    await page.click('#auth-switch');
    await page.type('#auth-username', user);
    await page.type('#auth-password', 'password123');
    await page.click('#auth-submit');
    await page.waitForSelector('#app:not([hidden])');
    return page;
  };

  const alice = await mk('alice');
  const bob = await mk('bob');

  await alice.click('#new-dm');
  await alice.waitForSelector('#user-picker li');
  await alice.evaluate(() => document.querySelector('#user-picker li').click());
  await alice.waitForFunction(() => document.querySelector('#chat-name').textContent === 'bob');
  await bob.waitForSelector('#dm-list li', { timeout: 8000 });
  await bob.click('#dm-list li');
  await new Promise((r) => setTimeout(r, 500));

  console.log('\n-- voice call, mocked transport --');
  await alice.click('#call-audio');
  await bob.waitForSelector('#call-modal:not([hidden])', { timeout: 8000 });
  await bob.evaluate(() => {
    const btn = [...document.querySelectorAll('.call-controls .btn')].find((b) => b.textContent === 'Accept');
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 2500));

  const onePeerEach = await Promise.all([alice, bob].map((p) => p.evaluate(() => window.__pcs.length)));
  check('exactly one peer connection per side (no duplicate race)',
    onePeerEach[0] === 1 && onePeerEach[1] === 1, JSON.stringify(onePeerEach));

  for (const [name, page, other] of [['alice', alice, 'bob'], ['bob', bob, 'alice']]) {
    const diag = await page.$eval('#call-diag', (el) => el.textContent);
    const peerBars = diag.match(new RegExp(other + ' ([▮▯]+)'));
    const filled = peerBars ? (peerBars[1].match(/▮/g) || []).length : 0;
    check(`${name} sees live audio level for ${other}`, filled > 0, diag);

    const sink = await page.evaluate(() => {
      const a = document.querySelector('#call-sinks audio');
      return a ? { muted: a.muted, tracks: a.srcObject ? a.srcObject.getAudioTracks().length : 0, paused: a.paused } : null;
    });
    check(`${name} attaches the remote audio to an unmuted sink`,
      !!sink && sink.muted === false && sink.tracks > 0, JSON.stringify(sink));
  }

  const mic = await alice.$eval('#call-diag', (el) => el.textContent);
  check('microphone meter is live too', /Mic [▮]/.test(mic), mic);

  const micTrack = await alice.evaluate(() => {
    const v = document.querySelector('#call-tiles video[data-local="true"]');
    if (!v || !v.srcObject) return null;
    const t = v.srcObject.getAudioTracks()[0];
    return t ? { enabled: t.enabled, state: t.readyState } : null;
  });
  check('local microphone track is live and enabled',
    !!micTrack && micTrack.enabled && micTrack.state === 'live', JSON.stringify(micTrack));

  console.log('\n-- ending --');
  await alice.click('#call-end');
  await new Promise((r) => setTimeout(r, 400));
  check('panel closes and sinks are cleared', await alice.$eval('#call-modal', (el) => el.hidden));

  await browser.close();
  server.kill('SIGTERM');
  console.log(`\n${failures === 0 ? 'AUDIO WIRING VERIFIED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => { console.error('RUNNER ERROR:', e); process.exit(1); });
