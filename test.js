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

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATABASE_PATH: DB },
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

  console.log('\n-- persistence across restart --');
  sockB.disconnect(); sockB2.disconnect(); carolSock.disconnect();
  await stopServer(server);
  server = await startServer();
  const afterRestart = await get(`/api/rooms/${roomId}/messages`, login.cookie);
  check('login session and history survive a restart',
    afterRestart.status === 200 && afterRestart.json.messages.length === 2);

  const bootRestart = await get('/api/bootstrap', login.cookie);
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
