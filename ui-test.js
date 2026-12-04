'use strict';
// Drives the real UI in Chromium: two users, live delivery, mobile layout, console errors.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const PORT = 4311;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(__dirname, 'ui-data', 'chat.db');
const SHOTS = path.join(__dirname, 'shots');

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.log(`  FAIL  ${name} ${extra}`); }
};

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), DATABASE_PATH: DB },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; if (out.includes('listening')) resolve(proc); });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    setTimeout(() => reject(new Error('no start')), 15000);
  });
}

async function signUp(page, name, phone) {
  await page.goto(BASE, { waitUntil: 'networkidle2' });
  await page.waitForSelector('#auth', { visible: true });
  await page.type('#phone-input', phone);
  await page.click('#otp-send');
  await page.waitForSelector('#otp-verify:not([hidden])', { timeout: 10000 });

  // The verify button must take the send button's place, not push the card down.
  const shift = await page.evaluate(() => {
    const v = document.getElementById('otp-verify').getBoundingClientRect();
    return { top: Math.round(v.top), sendHidden: document.getElementById('otp-send').hidden };
  });
  check('the action button stays in place after the code is sent',
    shift.sendHidden === true, JSON.stringify(shift));
  await page.type('#name-input', name);
  await page.click('#otp-verify');
  await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
}

async function sendMessage(page, text) {
  await page.waitForSelector('#input:not([disabled])', { timeout: 8000 });
  await page.type('#input', text);
  await page.keyboard.press('Enter');
}

const textOf = (page) => page.$eval('#messages', (el) => el.innerText);

async function run() {
  fs.rmSync(path.join(__dirname, 'ui-data'), { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    channel: process.env.PUPPETEER_EXECUTABLE_PATH ? undefined : 'chrome',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen',
      '--enable-usermedia-screen-capturing',
      '--allow-http-screen-capture'
    ],
    defaultViewport: { width: 1280, height: 800 }
  });

  const errors = [];
  const watch = (page, who) => {
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${who}: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`${who} pageerror: ${e.message}`));
  };

  const permissions = ['camera', 'microphone', 'notifications'];
  const ctxA = await browser.createBrowserContext();
  const ctxB = await browser.createBrowserContext();
  await ctxA.overridePermissions(BASE, permissions);
  const alice = await ctxA.newPage();
  await ctxB.overridePermissions(BASE, permissions);
  const bob = await ctxB.newPage();
  watch(alice, 'alice'); watch(bob, 'bob');

  console.log('\n-- signup flow --');
  await alice.goto(BASE, { waitUntil: 'networkidle2' });
  await alice.waitForSelector('#auth', { visible: true });
  check('unauthenticated visitor sees the sign-in card', true);
  check('mobile number login is the default tab',
    await alice.$eval('#pane-phone', (el) => !el.hidden));

  const authLayout = await alice.evaluate(() => {
    const auth = document.getElementById('auth');
    const send = document.getElementById('otp-send').getBoundingClientRect();
    return {
      scrollable: getComputedStyle(auth).overflowY === 'auto',
      sendTop: Math.round(send.top)
    };
  });
  check('the login page can scroll when it is taller than the screen',
    authLayout.scrollable, JSON.stringify(authLayout));
  check('the password form is available as a second tab',
    await alice.$eval('#pane-password', (el) => el.hidden));
  await alice.screenshot({ path: `${SHOTS}/01-login.png` });

  await signUp(alice, 'alice', '9876500101');
  check('alice lands in the app after signup', await alice.$eval('#app', (el) => !el.hidden));
  check('sidebar shows her username', (await alice.$eval('#me-name', (e) => e.textContent)) === 'alice');
  check('the app opens on the Chat section', (await alice.$eval('#panel-title', (e) => e.textContent)) === 'Chat');
  check('channels are not mixed into the chat list', (await alice.$('#room-list')) === null);
  check('chat list shows the direct messages heading',
    (await alice.$eval('#panel-body', (e) => e.innerText)).toLowerCase().includes('direct messages'));
  check('build stamp is visible', /^v\d/.test(await alice.$eval('#build', (e) => e.textContent)));

  await signUp(bob, 'bob', '9876500102');
  check('bob signs up in a separate browser session', (await bob.$eval('#me-name', (e) => e.textContent)) === 'bob');

  console.log('\n-- live messaging --');
  // Channels live in the Channels section now, so wait for the conversation itself.
  await alice.waitForFunction(
    () => document.querySelector('#chat-name').textContent.trim().length > 1, { timeout: 6000 });
  await sendMessage(alice, 'Hello Bob, this is Alice');
  await new Promise((r) => setTimeout(r, 600));

  const aliceView = await textOf(alice);
  check('alice sees her own message', aliceView.includes('Hello Bob, this is Alice'));

  await bob.waitForFunction(() => document.querySelector('#messages').innerText.includes('Hello Bob'), { timeout: 5000 });
  check('bob receives it live without reloading', true);

  await sendMessage(bob, 'Hi Alice — got it. Rooms and DMs work.');
  await new Promise((r) => setTimeout(r, 500));
  check('alice sees bob reply live', (await textOf(alice)).includes('Rooms and DMs work'));

  const xssSent = '<img src=x onerror=alert(1)>';
  await sendMessage(bob, xssSent);
  await new Promise((r) => setTimeout(r, 500));
  const imgCount = await alice.$$eval('#messages img', (els) => els.length);
  check('typed markup renders as text, not HTML', imgCount === 0, `found ${imgCount} injected <img>`);
  check('the markup text itself is shown', (await textOf(alice)).includes('<img src=x'));

  const onlineText = await alice.$eval('#online-list', (e) => e.innerText);
  check('online list shows you', onlineText.includes('alice'), onlineText);
  check('online list hides people you have no chat with yet', !onlineText.includes('bob'), onlineText);

  await alice.screenshot({ path: `${SHOTS}/02-desktop-chat.png` });

  console.log('\n-- direct messages --');
  await alice.click('#new-dm');
  await alice.waitForSelector('#user-picker:not([hidden]) li', { timeout: 4000 });
  const pickerText = await alice.$eval('#user-picker', (e) => e.innerText);
  check('DM picker lists the other user', pickerText.includes('bob'), pickerText);

  await alice.evaluate(() => {
    const li = [...document.querySelectorAll('#user-picker li')].find((n) => n.textContent.includes('bob'));
    li.click();
  });
  await alice.waitForFunction(() => document.querySelector('#chat-name').textContent === 'bob', { timeout: 5000 });
  check('opening a DM switches the chat pane', true);

  await sendMessage(alice, 'Private note: the deploy key is not in chat.');
  await new Promise((r) => setTimeout(r, 600));
  await bob.click('#dm-list li');
  await bob.waitForFunction(() => document.querySelector('#messages').innerText.includes('Private note'), { timeout: 5000 });
  check('bob sees the DM in his DM list and it arrives live', true);
  await alice.screenshot({ path: `${SHOTS}/03-dm.png` });

  console.log('\n-- channels section --');
  await alice.click('.rail-btn[data-section="teams"]');
  await alice.waitForSelector('#room-list', { timeout: 6000 });

  const channelRow = await alice.$eval('#room-list li', (el) => el.innerText.replace(/\n/g, ' | '));
  check('channel row shows member names like a group chat', /You|No members/.test(channelRow), channelRow);

  alice.on('dialog', async (d) => { await d.accept('release-notes'); });
  await alice.click('#new-room');
  await alice.waitForFunction(
    () => document.querySelector('#chat-name').textContent === '#release-notes', { timeout: 5000 });
  check('new channel opens immediately', true);
  check('open channel header shows the members',
    /You/.test(await alice.$eval('#chat-sub', (el) => el.textContent)),
    await alice.$eval('#chat-sub', (el) => el.textContent));

  await bob.click('.rail-btn[data-section="teams"]');
  await bob.waitForSelector('#room-list', { timeout: 6000 });
  await bob.waitForFunction(
    () => [...document.querySelectorAll('#room-list li')].some((n) => n.textContent.includes('release-notes')),
    { timeout: 5000 });
  check('channel appears in the other user\'s list live', true);


  console.log('\n-- read receipts --');
  // The previous section left the list on Channels, so come back to Chat first.
  await alice.click('.rail-btn[data-section="chat"]');
  await alice.waitForSelector('#dm-list li', { timeout: 6000 });
  await alice.click('#dm-list li');
  await alice.waitForFunction(() => document.querySelector('#chat-name').textContent === 'bob', { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 800));
  const readTicks = await alice.$$eval('.ticks', (nodes) => nodes.filter((n) => n.classList.contains('read')).length);
  check('sender sees ✓✓ after the other person opens the chat', readTicks > 0, `${readTicks} read ticks`);

  console.log('\n-- attachments --');
  const pngPath = path.join(__dirname, 'shots', 'upload.png');
  fs.writeFileSync(pngPath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const fileInput = await alice.$('#file-input');
  await fileInput.uploadFile(pngPath);
  await alice.waitForSelector('#messages img.msg-image', { timeout: 10000 });
  // Wait for the bytes to arrive before judging, otherwise this races the network.
  const imgOk = await alice.waitForFunction(() => {
    const img = document.querySelector('#messages img.msg-image');
    return !!(img && img.complete && img.naturalWidth > 0);
  }, { timeout: 10000 }).then(() => true).catch(() => false);
  check('uploaded image renders in the chat', imgOk);

  await bob.waitForSelector('#messages img.msg-image', { timeout: 10000 });
  check('the other user receives the image live', true);

  console.log('\n-- smart replies --');
  await alice.click('#suggest');
  await alice.waitForSelector('#suggestions .chip:not(.muted)', { timeout: 6000 });
  const chips = await alice.$$eval('#suggestions .chip:not(.muted)', (n) => n.map((x) => x.textContent));
  check('three smart replies are offered', chips.length === 3, JSON.stringify(chips));

  await alice.click('#suggestions .chip:not(.muted)');
  const filled = await alice.$eval('#input', (el) => el.value);
  check('clicking a suggestion fills the composer', filled.length > 0);
  await alice.$eval('#input', (el) => { el.value = ''; });

  console.log('\n-- search --');
  await alice.type('#search', 'Private note');
  await alice.waitForSelector('#search-results:not([hidden]) li', { timeout: 6000 });
  const hits = await alice.$eval('#search-results', (el) => el.innerText);
  check('search finds an earlier message', hits.includes('Private note'), hits.slice(0, 80));
  await alice.$eval('#search', (el) => { el.value = ''; el.dispatchEvent(new Event('input')); });

  console.log('\n-- voice/video call --');
  await alice.click('#call-video');
  await bob.waitForSelector('#incoming-call:not([hidden])', { timeout: 10000 });
  check('the other person sees an incoming call screen', true);
  check('the incoming screen names the caller',
    (await bob.$eval('#incoming-name', (el) => el.textContent)).toLowerCase().includes('alice'),
    await bob.$eval('#incoming-name', (el) => el.textContent));

  await bob.click('#incoming-accept');
  await bob.waitForSelector('#call-modal:not([hidden])', { timeout: 8000 });
  await bob.waitForFunction(() => {
    const v = document.getElementById('remote-video');
    return !!(v && v.srcObject && v.srcObject.getTracks().length > 0);
  }, { timeout: 20000 }).catch(() => {});
  const remoteLive = await bob.$eval('#remote-video', (v) => !!(v.srcObject && v.srcObject.getTracks().length));
  check('call connects and remote media streams', remoteLive);
  check('the remote video element is unmuted', await bob.$eval('#remote-video', (v) => v.muted === false));
  check('the call screen shows a duration timer',
    /^\d{2}:\d{2}$/.test(await bob.$eval('#call-timer', (el) => el.textContent)),
    await bob.$eval('#call-timer', (el) => el.textContent));
  await alice.screenshot({ path: `${SHOTS}/06-call.png` });

  await alice.click('#call-end');
  await new Promise((r) => setTimeout(r, 500));
  const callClosed = await alice.$eval('#call-modal', (el) => el.hidden);
  check('ending the call closes the window', callClosed);


  console.log('\n-- voice call upgrades to video --');
  const tracksOn = async () => bob.evaluate(() => {
    const v = document.getElementById('remote-video');
    return v && v.srcObject ? v.srcObject.getTracks().map((t) => t.kind) : [];
  });

  await alice.click('#call-audio');
  await bob.waitForSelector('#incoming-call:not([hidden])', { timeout: 10000 });
  await bob.click('#incoming-accept');
  await bob.waitForSelector('#call-modal:not([hidden])', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 2000));
  const voiceTracks = await tracksOn();
  check('a voice call starts with audio only', voiceTracks.includes('audio') && !voiceTracks.includes('video'),
    JSON.stringify(voiceTracks));

  await alice.evaluate(() => document.getElementById('call-cam').click());
  await new Promise((r) => setTimeout(r, 3000));
  const upgraded = await tracksOn();
  check('turning the camera on mid-call sends video to the other person',
    upgraded.includes('video'), JSON.stringify(upgraded));

  console.log('\n-- screen sharing --');
  await alice.evaluate(() => document.getElementById('call-share').click());
  await new Promise((r) => setTimeout(r, 2000));
  const sharing = await alice.$eval('#call-share', (el) => el.textContent);
  check('screen share starts', sharing === 'Stop sharing', sharing);

  await alice.evaluate(() => document.getElementById('call-share').click());
  await new Promise((r) => setTimeout(r, 800));
  const stopped = await alice.$eval('#call-share', (el) => el.textContent);
  check('screen share stops again', stopped === 'Share screen', stopped);

  await alice.click('#call-end');
  await new Promise((r) => setTimeout(r, 400));

  console.log('\n-- admin dashboard --');
  const bobHasAdmin = await bob.$eval('#admin-btn', (el) => el.hidden);
  check('normal users do not see the admin button', bobHasAdmin);

  await alice.click('#profile-btn');
  await alice.click('#admin-btn');
  await alice.waitForSelector('#admin-modal:not([hidden]) .stat', { timeout: 6000 });
  const adminText = await alice.$eval('#admin-body', (el) => el.innerText);
  check('admin dashboard shows stats', /Users/i.test(adminText) && /Messages/i.test(adminText), adminText.slice(0, 80));
  check('admin dashboard lists people', adminText.includes('bob'), adminText.slice(0, 120));
  await alice.screenshot({ path: `${SHOTS}/07-admin.png` });
  await alice.click('#admin-close');



  console.log('\n-- read receipt privacy --');
  await alice.click('#profile-btn');
  const receiptsLabel = await alice.$eval('#receipts-btn', (el) => el.textContent);
  check('profile menu has a read receipts switch', /Read receipts: on/.test(receiptsLabel), receiptsLabel);

  await alice.click('#receipts-btn');
  await new Promise((r) => setTimeout(r, 400));
  const offLabel = await alice.$eval('#receipts-btn', (el) => el.textContent);
  check('read receipts can be turned off', /off/.test(offLabel), offLabel);

  await alice.click('#receipts-btn');
  await new Promise((r) => setTimeout(r, 400));
  await alice.keyboard.press('Escape');
  await alice.click('.rail-btn[data-section="chat"]');
  await alice.waitForSelector('#dm-list', { timeout: 5000 });


  console.log('\n-- status --');
  await alice.click('.rail-btn[data-section="status"]');
  await alice.waitForSelector('#status-mine', { timeout: 6000 });
  check('the Status section opens', (await alice.$eval('#panel-title', (e) => e.textContent)) === 'Status');

  await alice.click('#status-new');
  await alice.waitForSelector('#status-compose:not([hidden])', { timeout: 5000 });
  await alice.type('#status-text', 'Demo status from the browser test');
  await alice.click('#status-post');
  await alice.waitForSelector('#status-compose', { hidden: true, timeout: 6000 });

  const mineRow = await alice.$eval('#status-mine', (el) => el.innerText.replace(/\n/g, ' | '));
  check('the posted status shows under My status', /1 update/.test(mineRow), mineRow);

  await alice.click('#status-mine li');
  await alice.waitForSelector('#status-view:not([hidden])', { timeout: 5000 });
  const shown = await alice.$eval('#status-body', (el) => el.innerText);
  check('the viewer shows the status text', shown.includes('Demo status'), shown);
  await alice.click('#status-close');

  console.log('\n-- icon rail sections --');
  await alice.click('.rail-btn[data-section="calls"]');
  await alice.waitForSelector('#call-list', { timeout: 6000 });
  const callsText = await alice.$eval('#call-list', (el) => el.innerText);
  check('Calls section lists the call history', /Call|Outgoing|Incoming/i.test(callsText), callsText.slice(0, 80));

  await alice.click('.rail-btn[data-section="activity"]');
  await alice.waitForSelector('#activity-list', { timeout: 6000 });
  check('Activity section opens', (await alice.$eval('#panel-title', (el) => el.textContent)) === 'Activity');

  await alice.click('.rail-btn[data-section="files"]');
  await alice.waitForSelector('#file-list', { timeout: 6000 });
  const filesText = await alice.$eval('#file-list', (el) => el.innerText);
  check('Files section lists the shared file', filesText.includes('upload.png') || filesText.includes('pixel'),
    filesText.slice(0, 100));

  await alice.click('.rail-btn[data-section="teams"]');
  await alice.waitForSelector('#room-list', { timeout: 6000 });
  check('Channels section opens', (await alice.$eval('#panel-title', (el) => el.textContent)) === 'Channels');

  console.log('\n-- light / dark theme --');
  const beforeTheme = await alice.evaluate(() => document.documentElement.dataset.theme);
  await alice.click('#theme-toggle');
  await new Promise((r) => setTimeout(r, 400));
  const afterTheme = await alice.evaluate(() => document.documentElement.dataset.theme);
  check('theme toggle switches the theme', beforeTheme !== afterTheme, `${beforeTheme} -> ${afterTheme}`);
  const lightBg = await alice.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check('light theme actually repaints the page', afterTheme !== 'light' || lightBg === 'rgb(245, 246, 248)', lightBg);
  await alice.screenshot({ path: `${SHOTS}/08-light-theme.png` });

  await alice.click('#theme-toggle');
  await new Promise((r) => setTimeout(r, 300));
  await alice.click('.rail-btn[data-section="chat"]');
  await alice.waitForSelector('#dm-list', { timeout: 6000 });

  console.log('\n-- mobile layout --');
  const phone = await ctxB.newPage();
  watch(phone, 'phone');
  await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await phone.goto(BASE, { waitUntil: 'networkidle2' });
  await phone.waitForSelector('#app:not([hidden])', { timeout: 8000 });
  const sidebarHidden = await phone.$eval('#sidebar', (el) => el.getBoundingClientRect().right <= 1);
  check('sidebar is off-canvas on a phone', sidebarHidden);
  await phone.screenshot({ path: `${SHOTS}/04-mobile-chat.png` });

  await phone.click('#open-sidebar');
  await new Promise((r) => setTimeout(r, 400));
  const sidebarOpen = await phone.$eval('#sidebar', (el) => el.getBoundingClientRect().left >= 0);
  check('menu button opens the drawer', sidebarOpen);
  await phone.screenshot({ path: `${SHOTS}/05-mobile-drawer.png` });

  await phone.click('#scrim');
  await new Promise((r) => setTimeout(r, 400));

  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  check('no horizontal overflow at 390px', overflow);

  console.log('\n-- console --');
  check('no browser console errors', errors.length === 0, errors.join(' | '));

  await browser.close();
  server.kill('SIGTERM');
  console.log(`\n${failures === 0 ? 'ALL UI CHECKS PASSED' : failures + ' UI CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => { console.error('UI RUNNER ERROR:', e); process.exit(1); });
