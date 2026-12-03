'use strict';

const list = document.getElementById('check-list');
const summary = document.getElementById('check-summary');

function row(label, state, detail) {
  const li = document.createElement('li');
  li.className = 'check-row ' + state; // ok | bad | wait
  const name = document.createElement('strong');
  name.textContent = label;
  const note = document.createElement('span');
  note.textContent = detail;
  li.append(name, note);
  list.append(li);
  return li;
}

async function run() {
  list.innerHTML = '';
  summary.textContent = 'Checking…';
  let mic = false, stun = false, relay = false, turnConfigured = false;

  // 1. microphone
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mic = true;
    row('Microphone', 'ok', 'permission granted, device is live');
  } catch (err) {
    row('Microphone', 'bad', 'blocked: ' + (err.name || err.message));
  }

  // 2. what the server tells the browser to use
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  try {
    const boot = await fetch('/api/bootstrap', { credentials: 'same-origin' }).then((r) => r.json());
    if (boot && boot.rtc && Array.isArray(boot.rtc.iceServers)) iceServers = boot.rtc.iceServers;
  } catch { /* keep the default */ }

  turnConfigured = iceServers.some((s) => String(s.urls).includes('turn'));
  row('Relay configured', turnConfigured ? 'ok' : 'wait',
    turnConfigured ? 'TURN server is in the config' : 'no TURN server — only direct connections');

  // 3. gather candidates and see which kinds this network allows
  const pc = new RTCPeerConnection({ iceServers });
  const types = new Set();
  pc.onicecandidate = (event) => {
    if (event.candidate && event.candidate.type) types.add(event.candidate.type);
  };

  try {
    pc.createDataChannel('probe');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((resolve) => setTimeout(resolve, 9000));
  } catch (err) {
    row('Network probe', 'bad', 'failed: ' + (err.message || err.name));
  }

  stun = types.has('srflx');
  relay = types.has('relay');

  row('Direct path (STUN)', stun ? 'ok' : 'bad',
    stun ? 'your network allows a direct connection' : 'blocked — this is the usual reason for silent calls');
  row('Relay path (TURN)', relay ? 'ok' : (turnConfigured ? 'bad' : 'wait'),
    relay ? 'the relay is reachable, calls will work on any network'
          : (turnConfigured ? 'relay configured but unreachable' : 'no relay to fall back on'));

  if (stream) stream.getTracks().forEach((t) => t.stop());
  try { pc.close(); } catch { /* ignore */ }

  // 4. plain answer
  if (mic && stun && relay) summary.textContent = 'Everything works: calls should connect and carry sound on this network.';
  else if (mic && stun) summary.textContent = 'Calls will work between devices on the same network. For a phone on mobile data, add a TURN server.';
  else if (mic && relay) summary.textContent = 'Direct connections are blocked, but the relay works — calls should still connect.';
  else if (mic) summary.textContent = 'Your microphone is fine, but this network blocks the media path. Calls will connect and stay silent until a TURN server is added.';
  else summary.textContent = 'The microphone is blocked. Allow it in the browser (the padlock icon) and run the check again.';
}

document.getElementById('again').addEventListener('click', run);
run();
