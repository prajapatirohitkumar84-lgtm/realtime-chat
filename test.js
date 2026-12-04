'use strict';
// End-to-end check: boots the real server, drives it over HTTP + Socket.IO.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');

const PORT = 4310;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(__dirname, 'test-data', 'chat.db');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.log(`  FAIL  ${name} ${extra}`); }
}

function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATABASE_PATH: DB, ALLOW_PASSWORD_SIGNUP: '1', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('listening')) resolve(proc);
    });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (code) => { if (!out.includes('listening')) reject(new Error('server exited ' + code)); });
    setTimeout(() => reject(new Error('server did not start')), 15000);
  });
}

function stopServer(proc) {
  return new Promise((res) => {
    proc.on('exit', res);
    proc.kill('SIGTERM');
    setTimeout(() => { proc.kill('SIGKILL'); res(); }, 4000);
  });
}

function cookieFrom(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  const c = (raw || []).filter(Boolean).join('; ');
  const m = c.match(/chat_sid=([a-f0-9]+)/);
  return m ? `chat_sid=${m[1]}` : null;
}

async function post(p, body, cookie) {
  const res = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json, cookie: cookieFrom(res) };
}

async function get(p, cookie) {
  const res = await fetch(BASE + p, { headers: cookie ? { Cookie: cookie } : {} });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}


async function uploadFile(pathname, cookie, bytes, filename, mime) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mime }), filename);
  const res = await fetch(BASE + pathname, { method: 'POST', headers: { Cookie: cookie }, body: form });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

function connect(cookie) {
  return new Promise((resolve, reject) => {
    const s = io(BASE, { extraHeaders: { Cookie: cookie }, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
    setTimeout(() => reject(new Error('socket connect timeout')), 5000);
  });
}

function waitFor(socket, event, ms = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    socket.once(event, (payload) => { clearTimeout(t); resolve(payload); });
  });
}

async function run() {
  fs.rmSync(path.join(__dirname, 'test-data'), { recursive: true, force: true });

  console.log('\n-- boot --');
  let server = await startServer();
  check('server boots and listens', true);

  console.log('\n-- auth --');
  const badName = await post('/api/register', { username: 'a', password: 'longenough' });
  check('rejects 1-char username (400)', badName.status === 400, JSON.stringify(badName.json));

  const badPass = await post('/api/register', { username: 'alice', password: 'short' });
  check('rejects short password (400)', badPass.status === 400, JSON.stringify(badPass.json));

  const alice = await post('/api/register', { username: 'alice', password: 'correct-horse' });
  check('registers alice (201)', alice.status === 201 && alice.json.user.username === 'alice');
  check('sets an HttpOnly session cookie', /chat_sid=[a-f0-9]{64}/.test(alice.cookie || ''));

  const dup = await post('/api/register', { username: 'ALICE', password: 'correct-horse' });
  check('username is case-insensitively unique (409)', dup.status === 409, JSON.stringify(dup.json));

  const bob = await post('/api/register', { username: 'bob', password: 'hunter2hunter2' });
  const carol = await post('/api/register', { username: 'carol', password: 'hunter2hunter2' });
  check('registers bob and carol', bob.status === 201 && carol.status === 201);

  const wrongPass = await post('/api/login', { username: 'alice', password: 'nope-nope-nope' });
  check('rejects wrong password (401)', wrongPass.status === 401);

  const login = await post('/api/login', { username: 'alice', password: 'correct-horse' });
  check('logs in with correct password', login.status === 200 && !!login.cookie);

  const anon = await get('/api/bootstrap', null);
  check('signed-out bootstrap returns no user', anon.status === 200 && anon.json.user === null);

  const anonHistory = await get('/api/rooms/1/messages', null);
  check('history requires sign-in (401)', anonHistory.status === 401);

  const meRes = await get('/api/me', login.cookie);
  check('/api/me returns the session user', meRes.json && meRes.json.user.username === 'alice');

  const boot = await get('/api/bootstrap', login.cookie);
  check('bootstrap seeds #general', boot.json.rooms.some((r) => r.name === 'general'));

  const authCfg = await get('/api/auth/config');
  check('the login screen can ask whether SMS is configured',
    authCfg.status === 200 && ['dev', 'msg91', 'twilio'].includes(authCfg.json.sms),
    JSON.stringify(authCfg.json));

  const checkPage = await fetch(`${BASE}/check.html`);
  check('the call self-check page is served', checkPage.status === 200, String(checkPage.status));
  check('bootstrap hands the browser its ICE servers',
    Array.isArray(boot.json.rtc.iceServers) && boot.json.rtc.iceServers.length >= 1,
    JSON.stringify(boot.json.rtc));
  check('a relay is included by default, so different networks can connect',
    boot.json.rtc.iceServers.some((srv) => String(srv.urls).includes('turn:')),
    JSON.stringify(boot.json.rtc.iceServers));

  console.log('\n-- rooms + realtime --');
  const room = await post('/api/rooms', { name: 'design' }, login.cookie);
  check('creates channel (201)', room.status === 201 && room.json.room.name === 'design');
  const roomId = room.json.room.id;

  const dupRoom = await post('/api/rooms', { name: 'design' }, login.cookie);
  check('duplicate channel rejected (409)', dupRoom.status === 409);

  const badRoom = await post('/api/rooms', { name: 'No Spaces Allowed' }, login.cookie);
  check('invalid channel name rejected (400)', badRoom.status === 400);

  const sockA = await connect(login.cookie);
  const sockB = await connect(bob.cookie);
  check('both sockets connect with session cookie', sockA.connected && sockB.connected);

  let unauthRejected = false;
  try { await connect('chat_sid=deadbeef'); } catch { unauthRejected = true; }
  check('socket without valid session is rejected', unauthRejected);

  sockA.emit('room:join', roomId);
  await new Promise((r) => setTimeout(r, 200));

  const received = waitFor(sockA, 'message:new');
  const ack = await new Promise((resolve) => sockB.emit('message:send', { roomId, body: 'hello from bob' }, resolve));
  check('sender gets ok ack', ack && ack.ok === true, JSON.stringify(ack));

  const got = await received;
  check('realtime delivery bob -> alice', got && got.body === 'hello from bob' && got.username === 'bob');
  check('message carries room id and timestamp', got.room_id === roomId && !!got.created_at);

  const emptyAck = await new Promise((resolve) => sockB.emit('message:send', { roomId, body: '   ' }, resolve));
  check('empty message rejected', emptyAck && emptyAck.ok === false);

  const longAck = await new Promise((resolve) =>
    sockB.emit('message:send', { roomId, body: 'x'.repeat(2001) }, resolve));
  check('over-long message rejected', longAck && longAck.ok === false);

  const xss = '<img src=x onerror=alert(1)>';
  await new Promise((resolve) => sockB.emit('message:send', { roomId, body: xss }, resolve));
  await new Promise((r) => setTimeout(r, 150));

  console.log('\n-- history --');
  const hist = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('history returns both messages in order', hist.json.messages.length === 2 &&
    hist.json.messages[0].body === 'hello from bob');
  check('markup is stored verbatim, never executed', hist.json.messages[1].body === xss);


  console.log('\n-- channel membership --');
  const joined = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('opening a channel lists you as a member',
    Array.isArray(joined.json.room.members) && joined.json.room.members.includes('alice'),
    JSON.stringify(joined.json.room.members));

  await get(`/api/rooms/${roomId}/messages`, bob.cookie);
  const afterBob = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('someone else opening it joins as well',
    afterBob.json.room.members.includes('bob'), JSON.stringify(afterBob.json.room.members));

  const bootMembers = (await get('/api/bootstrap', login.cookie)).json.rooms.find((r) => r.id === roomId);
  check('bootstrap carries the member list for the sidebar',
    bootMembers.members.length >= 2, JSON.stringify(bootMembers));

  console.log('\n-- direct messages --');
  const dm = await post('/api/dm', { username: 'bob' }, login.cookie);
  check('opens DM with bob', dm.status === 200 && dm.json.room.username === 'bob');
  const dmId = dm.json.room.id;

  const dmAgain = await post('/api/dm', { username: 'bob' }, login.cookie);
  check('re-opening the same DM reuses one conversation', dmAgain.json.room.id === dmId);

  const selfDm = await post('/api/dm', { username: 'alice' }, login.cookie);
  check('cannot DM yourself (400)', selfDm.status === 400);

  const sockB2 = await connect(bob.cookie);
  sockB2.emit('room:join', dmId);
  await new Promise((r) => setTimeout(r, 150));
  const dmReceived = waitFor(sockB2, 'message:new');
  await new Promise((resolve) => sockA.emit('message:send', { roomId: dmId, body: 'secret dm' }, resolve));
  const dmMsg = await dmReceived;
  check('DM delivered to the other participant', dmMsg && dmMsg.body === 'secret dm');

  const bobView = await get(`/api/rooms/${dmId}/messages`, bob.cookie);
  check('both participants can read the DM', bobView.status === 200 && bobView.json.messages.length === 1);

  const carolView = await get(`/api/rooms/${dmId}/messages`, carol.cookie);
  check('outsider cannot read the DM (404)', carolView.status === 404);

  const carolSock = await connect(carol.cookie);
  const carolAck = await new Promise((resolve) => carolSock.emit('message:send', { roomId: dmId, body: 'sneaking in' }, resolve));
  check('outsider cannot post into the DM', carolAck && carolAck.ok === false);

  console.log('\n-- typing + presence --');
  const typingSeen = waitFor(sockA, 'typing');
  sockB2.emit('typing', { roomId: dmId });
  await new Promise((r) => setTimeout(r, 150));
  sockA.emit('room:join', dmId);
  await new Promise((r) => setTimeout(r, 100));
  sockB2.emit('typing', { roomId: dmId });
  const typing = await typingSeen;
  check('typing event reaches the other participant', typing.username === 'bob');

  sockA.disconnect();
  await new Promise((r) => setTimeout(r, 250));
  const bootAfter = await get('/api/bootstrap', bob.cookie);
  check('bootstrap lists other users for the DM picker', bootAfter.json.users.length === 2);


  // The typing section closed sockA, so open a fresh one for these checks.
  const sockA2 = await connect(login.cookie);
  sockA2.emit('room:join', roomId);
  await new Promise((r) => setTimeout(r, 200));

  console.log('\n-- attachments --');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const up = await uploadFile(`/api/rooms/${roomId}/upload`, login.cookie, png, 'pixel.png', 'image/png');
  check('image upload accepted (201)', up.status === 201, JSON.stringify(up.json));
  check('upload becomes an image message', up.json.message.kind === 'image' && !!up.json.message.file_id);

  const fileRes = await fetch(`${BASE}/api/files/${up.json.message.file_id}`, { headers: { Cookie: login.cookie } });
  const fileBytes = Buffer.from(await fileRes.arrayBuffer());
  check('file is served back with its type', fileRes.status === 200 &&
    fileRes.headers.get('content-type') === 'image/png', fileRes.status + ' ' + fileRes.headers.get('content-type'));
  check('served bytes match what was uploaded', fileBytes.equals(png), fileBytes.length + ' vs ' + png.length);

  const exe = await uploadFile(`/api/rooms/${roomId}/upload`, login.cookie, Buffer.from('MZ'), 'virus.exe', 'application/x-msdownload');
  check('executables are refused (400)', exe.status === 400, JSON.stringify(exe.json));

  const anonFile = await fetch(`${BASE}/api/files/${up.json.message.file_id}`);
  check('file download requires sign-in (401)', anonFile.status === 401);

  console.log('\n-- read receipts --');
  const aliceMsg = up.json.message;
  const readSeen = waitFor(sockA2, 'read:update');
  sockB.emit('read:set', { roomId, messageId: aliceMsg.id });
  const readEvent = await readSeen;
  check('sender is told the message was read', readEvent.lastReadId === aliceMsg.id && readEvent.roomId === roomId);

  const dmRead = await get(`/api/rooms/${dmId}/messages`, login.cookie);
  check('DM history exposes the other person\'s read position',
    Array.isArray(dmRead.json.reads) && dmRead.json.reads.length === 1);

  console.log('\n-- search --');
  const found = await get('/api/search?q=hello', login.cookie);
  check('search finds a message by text', found.json.results.length >= 1 &&
    found.json.results.some((r) => r.body.includes('hello from bob')), JSON.stringify(found.json.results).slice(0, 120));

  const notMine = await get('/api/search?q=secret', carol.cookie);
  check('search never leaks a DM the user is not in', notMine.json.results.length === 0,
    JSON.stringify(notMine.json.results));

  const shortTerm = await get('/api/search?q=a', login.cookie);
  check('one-letter searches return nothing', shortTerm.json.results.length === 0);

  console.log('\n-- smart replies --');
  const ai = await post('/api/ai/suggest', { roomId }, login.cookie);
  check('smart replies return three options', ai.status === 200 && ai.json.suggestions.length === 3,
    JSON.stringify(ai.json));
  check('without an API key it uses offline suggestions', ai.json.source === 'offline');

  console.log('\n-- admin --');
  const overview = await get('/api/admin/overview', login.cookie);
  check('first account is the admin and sees stats', overview.status === 200 && overview.json.users === 3,
    JSON.stringify(overview.json).slice(0, 100));
  check('overview counts messages and files', overview.json.messages > 0 && overview.json.files === 1);

  const forbidden = await get('/api/admin/overview', bob.cookie);
  check('normal users cannot open the admin API (403)', forbidden.status === 403);

  const bobId = boot.json.users.find((u) => u.username === 'bob').id;
  const carolId = boot.json.users.find((u) => u.username === 'carol').id;

  const deleteForeign = await fetch(`${BASE}/api/messages/${got.id}`, { method: 'DELETE', headers: { Cookie: carol.cookie } });
  check('cannot delete someone else\'s message (403)', deleteForeign.status === 403);

  const deleteOwn = await fetch(`${BASE}/api/messages/${got.id}`, { method: 'DELETE', headers: { Cookie: bob.cookie } });
  check('author can delete their own message', deleteOwn.status === 200);

  const afterDelete = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('deleted message disappears from history',
    !afterDelete.json.messages.some((m) => m.id === got.id));

  const ban = await post(`/api/admin/users/${carolId}/ban`, { banned: true }, login.cookie);
  check('admin can suspend a user', ban.status === 200 && ban.json.banned === true);

  const bannedLogin = await post('/api/login', { username: 'carol', password: 'hunter2hunter2' });
  check('suspended user cannot sign in (403)', bannedLogin.status === 403, JSON.stringify(bannedLogin.json));

  const bannedSession = await get('/api/bootstrap', carol.cookie);
  check('suspended user loses their existing session', bannedSession.json.user === null);

  const banAdmin = await post(`/api/admin/users/${bobId}/role`, { role: 'admin' }, login.cookie);
  check('admin can promote another user', banAdmin.status === 200 && banAdmin.json.role === 'admin');
  await post(`/api/admin/users/${bobId}/role`, { role: 'user' }, login.cookie);

  const unban = await post(`/api/admin/users/${carolId}/ban`, { banned: false }, login.cookie);
  check('admin can lift a suspension', unban.status === 200 && unban.json.banned === false);

  const carolBack = await post('/api/login', { username: 'carol', password: 'hunter2hunter2' });
  check('unsuspended user can sign in again', carolBack.status === 200);

  console.log('\n-- call signalling --');
  const callSeen = waitFor(sockB, 'call:signal');
  const aliceId = boot.json.user.id;
  sockA2.emit('call:signal', { to: bobId, type: 'offer', data: { sdp: 'fake-offer' } });
  const callEvent = await callSeen;
  check('call offer is relayed to the other user', callEvent.from === aliceId && callEvent.type === 'offer');

  const toSelf = waitFor(sockA2, 'call:signal', 1200).then(() => true).catch(() => false);
  sockA2.emit('call:signal', { to: aliceId, type: 'offer', data: {} });
  check('a call signal to yourself is ignored', (await toSelf) === false);


  console.log('\n-- call history --');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const audioSdp = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

  sockA2.emit('call:signal', { to: bobId, type: 'offer', data: { type: 'offer', sdp: audioSdp } });
  await sleep(250);
  sockB.emit('call:signal', { to: aliceId, type: 'answer', data: { type: 'answer', sdp: audioSdp } });
  await sleep(250);
  sockA2.emit('call:signal', { to: bobId, type: 'end', data: null });
  await sleep(250);

  const calls = await get('/api/calls', login.cookie);
  check('call history records the call', calls.json.calls.length >= 1, JSON.stringify(calls.json.calls).slice(0, 120));
  check('the caller sees it as outgoing', calls.json.calls[0].direction === 'outgoing');
  check('call kind is read from the SDP', calls.json.calls[0].kind === 'audio', calls.json.calls[0].kind);

  const bobCalls = await get('/api/calls', bob.cookie);
  check('the other person sees it as incoming', bobCalls.json.calls[0].direction === 'incoming');
  check('an answered call is marked ended', calls.json.calls[0].status === 'ended', calls.json.calls[0].status);

  // A call that is never answered counts as missed for the person receiving it.
  sockA2.emit('call:signal', { to: bobId, type: 'offer', data: { type: 'offer', sdp: audioSdp } });
  await sleep(250);
  sockA2.emit('call:signal', { to: bobId, type: 'end', data: null });
  await sleep(250);

  const bobCalls2 = await get('/api/calls', bob.cookie);
  check('an unanswered call is marked missed', bobCalls2.json.calls[0].status === 'missed', bobCalls2.json.calls[0].status);

  console.log('\n-- activity feed --');
  const act = await get('/api/activity', login.cookie);
  check('activity feed returns a list', Array.isArray(act.json.items));

  const bobAct = await get('/api/activity', bob.cookie);
  check('missed calls appear in the activity feed',
    bobAct.json.items.some((i) => i.type === 'call' && i.body.includes('Missed')), JSON.stringify(bobAct.json.items).slice(0, 160));

  console.log('\n-- shared files --');
  const dmUpload = await uploadFile(`/api/rooms/${dmId}/upload`, login.cookie, png, 'secret.png', 'image/png');
  check('upload into a DM works', dmUpload.status === 201);

  const myFiles = await get('/api/files', login.cookie);
  check('files panel lists the DM upload', myFiles.json.files.some((f) => f.name === 'secret.png'));
  check('files panel includes the channel upload', myFiles.json.files.some((f) => f.name === 'pixel.png'));

  const bobFiles = await get('/api/files', bob.cookie);
  check('the DM partner can see that file', bobFiles.json.files.some((f) => f.name === 'secret.png'));

  const carolCookie = carolBack.cookie || carol.cookie;
  const carolFiles = await get('/api/files', carolCookie);
  check('a DM file never appears for an outsider', !carolFiles.json.files.some((f) => f.name === 'secret.png'));


  console.log('\n-- admin rules --');
  const promoteByNormalUser = await post(`/api/admin/users/${carolId}/role`, { role: 'admin' }, bob.cookie);
  check('a normal user cannot promote anyone (403)', promoteByNormalUser.status === 403,
    JSON.stringify(promoteByNormalUser.json));

  const demoteLastAdmin = await post(`/api/admin/users/${aliceId}/role`, { role: 'user' }, login.cookie);
  check('the only admin cannot demote themselves (400)', demoteLastAdmin.status === 400,
    JSON.stringify(demoteLastAdmin.json));

  console.log('\n-- read receipt privacy --');
  const foreignRead = await fetch(`${BASE}/api/read`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: login.cookie },
    body: JSON.stringify({ roomId: dmId, messageId: 999999 })
  });
  check('a receipt must point at a message in that conversation (400)', foreignRead.status === 400);

  await post('/api/settings/read-receipts', { enabled: false }, bob.cookie);
  const bobBoot = await get('/api/bootstrap', bob.cookie);
  check('the preference is saved', bobBoot.json.user.readReceipts === false);

  const leaked = waitFor(sockA2, 'read:update', 1500).then(() => true).catch(() => false);
  sockB.emit('read:set', { roomId, messageId: aliceMsg.id });
  check('nothing is broadcast when the reader turned receipts off', (await leaked) === false);

  await post('/api/settings/read-receipts', { enabled: true }, bob.cookie);
  const restored = waitFor(sockA2, 'read:update', 2500);
  sockB.emit('read:set', { roomId, messageId: aliceMsg.id });
  check('receipts work again once turned back on', (await restored).lastReadId === aliceMsg.id);



  console.log('\n-- status updates --');
  const stText = await post('/api/status/text', { body: 'Selling a bike, 2019 model', audience: 'contacts' }, login.cookie);
  check('a text status can be posted', stText.status === 201 && stText.json.id > 0, JSON.stringify(stText.json));

  const stAll = await post('/api/status/text', { body: 'Open to everyone', audience: 'all' }, login.cookie);
  check('a public status can be posted', stAll.status === 201);

  const bobStatuses = await get('/api/status', bob.cookie);
  const bobSees = bobStatuses.json.groups.find((g) => g.mine === false && g.name === 'alice');
  check('a contact sees the status', !!bobSees && bobSees.items.length >= 1,
    JSON.stringify(bobStatuses.json.groups).slice(0, 140));

  const carolStatuses = await get('/api/status', carolCookie);
  const carolSees = carolStatuses.json.groups.find((g) => g.name === 'alice');
  check('a non-contact sees only the public one',
    !!carolSees && carolSees.items.length === 1 &&
    carolSees.items.every((i) => i.body === 'Open to everyone'),
    JSON.stringify(carolSees && carolSees.items.map((i) => i.body)));

  const stImage = await uploadFile('/api/status/media', login.cookie, png, 'story.png', 'image/png');
  check('a photo status can be posted', stImage.status === 201, JSON.stringify(stImage.json));

  const mediaRes = await fetch(`${BASE}/api/status/${stImage.json.id}/media`, { headers: { Cookie: bob.cookie } });
  check('the contact can load the photo', mediaRes.status === 200 &&
    mediaRes.headers.get('content-type') === 'image/png', String(mediaRes.status));

  const mediaBlocked = await fetch(`${BASE}/api/status/${stImage.json.id}/media`, { headers: { Cookie: carolCookie } });
  check('a non-contact cannot load a contacts-only photo', mediaBlocked.status === 404, String(mediaBlocked.status));

  const viewOne = await post(`/api/status/${stText.json.id}/view`, {}, bob.cookie);
  check('a view is recorded', viewOne.status === 200);

  const mineView = await get('/api/status', login.cookie);
  const mineGroup = mineView.json.groups.find((g) => g.mine);
  const viewedItem = mineGroup && mineGroup.items.find((i) => i.id === stText.json.id);
  check('the poster sees how many people viewed it', !!viewedItem && viewedItem.seen >= 1,
    JSON.stringify(viewedItem && viewedItem.seen));

  const foreignDelete = await fetch(`${BASE}/api/status/${stText.json.id}`, {
    method: 'DELETE', headers: { Cookie: bob.cookie }
  });
  check('nobody can delete someone else\'s status (403)', foreignDelete.status === 403, String(foreignDelete.status));

  const ownDelete = await fetch(`${BASE}/api/status/${stText.json.id}`, {
    method: 'DELETE', headers: { Cookie: login.cookie }
  });
  check('the owner can delete their status', ownDelete.status === 200, String(ownDelete.status));

  const statusAfterDelete = await get('/api/status', login.cookie);
  const stillThere = statusAfterDelete.json.groups.some((g) => g.items.some((i) => i.id === stText.json.id));
  check('the deleted status is gone', !stillThere);

  const emptyStatus = await post('/api/status/text', { body: '   ' }, login.cookie);
  check('an empty status is refused (400)', emptyStatus.status === 400, String(emptyStatus.status));

  console.log('\n-- group call invite --');
  const carolSock2 = await connect(carolBack.cookie);
  sockA2.emit('call:start', { callId: 'call-test-1', kind: 'audio', peers: [bobId] });
  await sleep(200);

  const inviteSeen = waitFor(carolSock2, 'call:invite', 3000);
  sockA2.emit('call:invite', { callId: 'call-test-1', to: carolId });
  const invite = await inviteSeen;
  check('a member can invite someone else into the call',
    invite.callId === 'call-test-1' && invite.from === aliceId, JSON.stringify(invite));

  const peersSeen = waitFor(carolSock2, 'call:peers', 3000);
  const joinedSeen = waitFor(sockB, 'call:peer-joined', 3000);
  carolSock2.emit('call:join', { callId: 'call-test-1' });
  const peers = await peersSeen;
  const joinedEvt = await joinedSeen;
  check('the invited person is told who is already in the call', peers.peers.length === 2, JSON.stringify(peers.peers));
  check('the others are told someone joined', joinedEvt.userId === carolId, JSON.stringify(joinedEvt));

  const leftSeen = waitFor(sockB, 'call:peer-left', 3000);
  carolSock2.emit('call:leave', { callId: 'call-test-1' });
  check('leaving the call is announced', (await leftSeen).userId === carolId);

  const outsiderInvite = waitFor(carolSock2, 'call:invite', 1200).then(() => true).catch(() => false);
  sockB.emit('call:invite', { callId: 'call-not-mine', to: carolId });
  check('nobody can invite into a call they are not in', (await outsiderInvite) === false);
  carolSock2.disconnect();


  console.log('\n-- phone + OTP login --');
  const otpReq = await post('/api/auth/otp/request', { phone: '9876500011' });
  check('an OTP request is accepted', otpReq.status === 200 && otpReq.json.ok === true,
    JSON.stringify(otpReq.json));
  check('without an SMS provider the code comes back for development',
    otpReq.json.channel === 'dev' && /^\d{6}$/.test(String(otpReq.json.devCode || '')),
    JSON.stringify(otpReq.json));

  const tooSoon = await post('/api/auth/otp/request', { phone: '9876500011' });
  check('a second code within a minute is refused (429)', tooSoon.status === 429, String(tooSoon.status));

  const badCode = await post('/api/auth/otp/verify', { phone: '9876500011', code: '000000' });
  check('a wrong code is rejected (401)', badCode.status === 401, String(badCode.status));

  const goodCode = await post('/api/auth/otp/verify', {
    phone: '9876500011',
    code: otpReq.json.devCode,
    name: 'Phone User'
  });
  check('the right code signs the person in', goodCode.status === 200 && !!goodCode.cookie,
    JSON.stringify(goodCode.json));
  check('a new phone account gets a readable name',
    goodCode.json.user && goodCode.json.user.name === 'Phone User', JSON.stringify(goodCode.json.user));

  const phoneBoot = await get('/api/bootstrap', goodCode.cookie);
  check('the phone session works on the API', phoneBoot.status === 200 &&
    phoneBoot.json.user && phoneBoot.json.user.username.length > 0);

  const badPhone = await post('/api/auth/otp/request', { phone: '12' });
  check('an invalid number is refused (400)', badPhone.status === 400, String(badPhone.status));

  console.log('\n-- searching for people --');
  const peopleHit = await get('/api/search?q=alice', bob.cookie);
  check('search returns people, not only messages',
    Array.isArray(peopleHit.json.people) && peopleHit.json.people.some((p) => p.username === 'alice'),
    JSON.stringify(peopleHit.json.people));


  console.log('\n-- email OTP --');
  const mailReq = await post('/api/auth/otp/request', { email: 'rohit@example.com' });
  check('an email code can be requested', mailReq.status === 200 && mailReq.json.target === 'email',
    JSON.stringify(mailReq.json));
  check('the email code comes back in development mode',
    /^\d{6}$/.test(String(mailReq.json.devCode || '')), String(mailReq.json.devCode));

  const mailVerify = await post('/api/auth/otp/verify', {
    email: 'rohit@example.com',
    code: mailReq.json.devCode,
    name: 'Mail User'
  });
  check('verifying the email code creates the account',
    mailVerify.status === 200 && mailVerify.json.user && mailVerify.json.user.name === 'Mail User',
    JSON.stringify(mailVerify.json));

  const mailBoot = await get('/api/bootstrap', mailVerify.cookie);
  check('the email session works', mailBoot.status === 200 && !!mailBoot.json.user);

  const badEmail = await post('/api/auth/otp/request', { email: 'not-an-email' });
  check('an invalid email is refused (400)', badEmail.status === 400, String(badEmail.status));

  const cfgEmail = await get('/api/auth/config');
  check('the login screen is told about the email channel',
    ['dev', 'smtp'].includes(cfgEmail.json.email), JSON.stringify(cfgEmail.json));

  console.log('\n-- persistence across restart --');
  sockA2.disconnect(); sockB.disconnect(); sockB2.disconnect(); carolSock.disconnect();
  await stopServer(server);
  server = await startServer({
    ALLOW_PASSWORD_SIGNUP: '0',
    ADMIN_USERNAME: 'carol',
    TURN_URL: 'turn:relay.test:3478',
    TURN_USERNAME: 'relayuser',
    TURN_CREDENTIAL: 'relaypass'
  });
  const closedSignup = await post('/api/register', { username: 'sneaky', password: 'password123' });
  check('password signup is closed once the flag is off (403)', closedSignup.status === 403,
    JSON.stringify(closedSignup.json));

  const carolBoot = await post('/api/login', { username: 'carol', password: 'hunter2hunter2' });
  check('ADMIN_USERNAME decides who is admin on boot',
    carolBoot.json && carolBoot.json.user && carolBoot.json.user.role === 'admin',
    JSON.stringify(carolBoot.json));
  const afterRestart = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('login session and history survive a restart',
    afterRestart.status === 200 && afterRestart.json.messages.length === 2);

  const bootRestart = await get('/api/bootstrap', login.cookie);
  const turnEntry = (bootRestart.json.rtc.iceServers || []).find((srv) => String(srv.urls).includes('relay.test'));
  check('a configured TURN relay reaches the browser',
    !!turnEntry && turnEntry.username === 'relayuser' && turnEntry.credential === 'relaypass',
    JSON.stringify(bootRestart.json.rtc));
  const names = bootRestart.json.rooms.map((r) => r.name);
  check('restart does not duplicate the starter channels',
    new Set(names).size === names.length, names.join(','));
  check('the created channel is still listed after restart', names.includes('design'));

  const dupAfterRestart = await post('/api/rooms', { name: 'general' }, login.cookie);
  check('starter channel name stays reserved after restart (409)', dupAfterRestart.status === 409);

  await stopServer(server);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => { console.error('TEST RUNNER ERROR:', err); process.exit(1); });
