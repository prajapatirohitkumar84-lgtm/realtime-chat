# Chat

A real-time chat app: channels, direct messages, file sharing, read receipts,
search, an admin dashboard, voice/video calls and accounts.
One Node process, one SQLite file, no external services to sign up for.

## What it does

- **Accounts** — a new account needs a **mobile number or email address plus a
  one-time code**; there is no way to register without one. Email codes work
  immediately (SMTP); SMS codes need a provider and, in India, DLT approval. The second tab only signs in existing
  username/password accounts. OTPs are hashed, valid 5 minutes, five
  attempts, one request per minute per number. Sessions are random tokens in an
  HttpOnly cookie, valid 30 days.
- **Channels** — three starter channels (`#general`, `#random`, `#help`) and a `+`
  button to create more. New channels appear in everyone's sidebar immediately.
- **Direct messages** — click `+` under Direct messages, pick a person. A DM is
  visible only to the two people in it, enforced on the server for both reading and sending.
- **Live delivery** — Socket.IO. Messages, new channels, new DMs, typing indicators
  and the online list all update without a reload.
- **History** — every message is stored in SQLite and the last 100 load when you open a conversation.
- **Safe rendering** — messages are inserted with `textContent`, so typed HTML or
  script tags show up as plain text and never run.
- **Group-style channel list** — each channel shows who is in it ("You, bob,
  carol"), like a group chat. Opening a channel joins you to it, and everyone
  else's list updates immediately.
- **Chats and channels are separate**, like a messaging app: the Chat section lists
  only your direct messages, and channels live in their own Channels section. Every
  name shows a green dot when that person is online.
- **Status updates** — post text, a photo or a video from the Status section. Each
  update disappears after 24 hours, and you choose the audience: contacts only, or
  everyone. A viewer plays them with progress bars, taps to move on, and the poster
  sees how many people and who viewed each update.
- **Teams-style layout** — an icon rail on the left switches the list column
  between Chat, Calls, Activity, Channels and Files, with the conversation on the
  right. Unread activity shows as a badge on the rail.
- **Call history** — every call is recorded with direction, type, status and
  duration. Missed calls are marked, and clicking one opens that DM.
- **Activity feed** — unread direct messages and missed calls in one list, newest
  first, each clickable.
- **Files** — every file shared in a channel or in your own DMs, with who sent it,
  where, its size and when. Files from other people's DMs never appear.
- **Light and dark themes** — toggle in the rail or the profile menu; the choice is
  remembered in the browser.
- **Mobile** — the list column becomes a slide-out drawer under 760px, next to the rail.
- **File sharing** — attach an image or any file up to 10 MB. Images render inline
  and open in a viewer; executables are refused. Downloads are access-checked, so a
  file in a DM cannot be opened by anyone outside that DM.
- **Read receipts** — in a direct message, your own messages show ✓ when sent and a
  blue ✓✓ once the other person has actually opened the chat. You can turn receipts
  off for yourself in the profile menu; nothing is then sent or shown. A receipt is
  only accepted for a message that really exists in that conversation.
- **Search** — searches the text of every message you are allowed to see. A DM you
  are not part of never appears in someone else's results.
- **Smart replies** — three suggested replies above the composer. Uses an AI model
  when `AI_API_KEY` is set, and falls back to local keyword-based suggestions
  (marked "Quick replies") when it is not.
- **Admin dashboard** — who is admin is decided by `ADMIN_USERNAME` (see the
  config table). Without it, the first account to register is the admin. Stats (users,
  messages, files, storage), suspend/unsuspend people, promote to admin, and
  delete any message. Suspended users are logged out and cannot sign in.
- **Call buttons are always visible** in the conversation header, labelled Voice
  and Video. Inside a channel they are disabled (calls are 1-to-1) instead of
  disappearing, so the feature is never mistaken for missing.
- **WhatsApp-style calling** — an incoming call takes over the screen with the
  caller's name and avatar, a ringing tone built with WebAudio, and big green
  accept / red decline buttons. The call itself is full screen: remote video,
  your own video in the corner, a running duration timer, and round controls for
  mute, camera, screen share and end. Voice calls show the avatar until a camera
  is switched on.
- **Voice and video calls** — the call opens as a small
  draggable panel over the chat, with one tile per person, a minimise button and
  mute / camera / screen share / end. You can turn the camera on in the middle of a
  voice call; the connection renegotiates so the other person sees it without
  rejoining.
- **Group calls** — "Add member" inside the call invites anyone else; they get a
  join prompt and connect to everyone already on the call (a peer-to-peer mesh, so
  each person sends their media to each other person). Best with 3-4 people.

## Presenting it (no network needed)

Calls are peer to peer, so the safest demo is one machine and two browser
windows — no WiFi, no NAT, nothing to go wrong.

- **Windows:** double-click `start-demo.bat`. It installs once, starts the server
  and opens a normal window plus an incognito one.
- **macOS / Linux:** run `./start-demo.sh` and open `http://localhost:3000` in a
  normal window and in a private window.

Make one account in each window, open a direct message, press Video, and accept.
The call connects over the loopback interface.

## Run it locally

Needs **Node.js 22 or newer** (`node -v` to check). The SQLite driver is N-API,
so it installs from a prebuilt binary — no compiler, no Visual Studio build tools,
on Windows, macOS or Linux.

```bash
npm install
npm start
```

A `.npmrc` in the project turns off install scripts: the SQLite driver ships a
prebuilt binary for Windows, macOS and Linux, so there is nothing to compile and
no build tools to install.

Open <http://localhost:3000>, create an account, then open a second browser
(or a private window) and create another account to see messages arrive live.

Data is stored in `data/chat.db`. Delete that file to start fresh.

```bash
npm test        # 40 API + realtime checks against the real server
npm run test:ui # drives the UI in Chrome: two users, DMs, mobile layout
```

`npm run test:call` replaces the browser's WebRTC with a stub that hands back a
real MediaStream, so the call wiring (ontrack, audio sink, level meter, single
peer connection per side) is verified without any network media. This is how the
audio path is tested on a machine where UDP is blocked.

`npm run test:ui` needs Chrome installed and `PUPPETEER_EXECUTABLE_PATH` pointing
at it (or a normal Chrome installation that puppeteer-core can find).

## Deploy it

The app is a single Node service that listens on `process.env.PORT` and needs one
writable directory for the database. That fits every common host.

**Render (one click, recommended).** Push this folder to GitHub, then in Render:
New → Blueprint → pick the repo. `render.yaml` sets everything up, including a
1 GB disk at `/var/data`.

> The free plan has no persistent disk, so history resets on each deploy. The
> blueprint asks for the Starter plan (about $7/month). To stay free, either
> accept resetting history, or swap SQLite for Render's free Postgres — the
> database calls are all in `db.js`, so that is the one file to change.

**Railway / Fly.io / any Docker host.** The image is `node:24-slim` and builds
in seconds, since nothing compiles.

```bash
docker build -t chat .
docker run -p 3000:3000 -v chat-data:/data chat
```

Mount a volume at `/data` on the host as well, or the database is wiped on redeploy.

**Any VPS.** `npm install --omit=dev && npm start` behind nginx or Caddy for HTTPS,
with `DATABASE_PATH` pointing at a directory that survives restarts. Put it under
systemd or pm2 so it restarts on reboot.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. Most hosts set this for you. |
| `DATABASE_PATH` | `./data/chat.db` | SQLite file. Point it at a mounted volume in production. |
| `NODE_ENV` | — | Set to `production` on a live host. |
| `TURN_URL` | — | Optional. TURN relay URL(s), comma separated, for calls across strict networks. |
| `TURN_USERNAME` | — | Optional. TURN username. |
| `TURN_CREDENTIAL` | — | Optional. TURN password. |
**India note:** OTP SMS to Indian numbers needs DLT registration (TRAI). The sender
ID and the message template must be approved on a DLT portal before any provider
will deliver it. Until that is done, codes only appear on screen (dev mode).

| `SMTP_HOST` | — | Optional. Sends OTP codes by email (any SMTP: Gmail app password, Zoho, Brevo). |
| `SMTP_PORT` | `587` | Optional. Usually 587 (starttls) or 465 (secure). |
| `SMTP_SECURE` | — | Optional. Set to `1` for port 465. |
| `SMTP_USER` | — | Optional. SMTP username. |
| `SMTP_PASS` | — | Optional. SMTP password or app password. |
| `MAIL_FROM` | `SMTP_USER` | Optional. From address on the code email. |
| `MSG91_AUTH_KEY` | — | Optional. Sends OTPs through MSG91. |
| `MSG91_TEMPLATE_ID` | — | Optional. MSG91 template that contains the OTP variable. |
| `TWILIO_ACCOUNT_SID` | — | Optional. Sends OTPs through Twilio instead. |
| `TWILIO_AUTH_TOKEN` | — | Optional. Twilio auth token. |
| `TWILIO_FROM` | — | Optional. Twilio sender number. |
| `ADMIN_USERNAME` | — | The username that is admin. Set this on a live host: without it, whoever registers first becomes admin — and on a host that resets its disk, that is a different person after every restart. |
| `AI_API_KEY` | — | Optional. Enables AI smart replies (OpenAI-compatible API). |
| `AI_API_URL` | `https://api.openai.com/v1/chat/completions` | Optional. Any OpenAI-compatible endpoint. |
| `AI_MODEL` | `gpt-4o-mini` | Optional. Model name for smart replies. |

Tested on Node 22, 24 and 26. `better-sqlite3` v13 is pinned deliberately: v11 and
earlier have no prebuilt binary for Node 24+, so `npm install` tries to compile
from source and fails on a machine without build tools.

Behind HTTPS (any real host), the session cookie is marked `Secure` automatically
from the `X-Forwarded-Proto` header.

## Files

```
server.js          HTTP routes, session auth, uploads, search, admin, AI, Socket.IO
db.js              schema, migrations, prepared statements, starter channels
public/index.html  sign-in card and app shell
public/app.js      client state, rendering, socket wiring
public/styles.css  styling, including the mobile drawer
test.js            API + realtime test suite
ui-test.js         browser test suite (two users, screenshots in shots/)
Dockerfile         multi-stage build with a /data volume
render.yaml        Render blueprint with a persistent disk
```

## Calls: STUN by default, TURN when a network blocks them

Calls use `stun:stun.l.google.com:19302` out of the box:

- Two devices on the **same WiFi** connect reliably.
- Two devices on **different networks** usually connect, but not always — mobile
  data and office firewalls often block the direct path, so the call shows
  "Connected" and stays silent.
- If no audio arrives within 15 seconds the window says so plainly instead of
  pretending the call is fine.

A TURN relay fixes those networks, and you can add one without touching code —
set these three variables on the host and the browser picks them up on load:

| Variable | Example |
| --- | --- |
| `TURN_URL` | `turn:relay.example.com:3478,turns:relay.example.com:5349` |
| `TURN_USERNAME` | `your-username` |
| `TURN_CREDENTIAL` | `your-password` |

Metered, Twilio and Cloudflare all offer a free TURN tier; coturn is the
self-hosted option.

Screen sharing uses the browser's own picker (`getDisplayMedia`), so it needs
HTTPS or localhost — Render gives you HTTPS, so it works there.

For a demo, test the call once on the two devices you will use. If it fails, add a
TURN server (Metered, Twilio, or your own coturn) to `RTC_CONFIG` in
`public/app.js` — that is the only change needed.

## Why there is no end-to-end encryption

E2E encryption means the server cannot read messages. That would also break three
things this app does on purpose: server-side **search**, the **admin dashboard**
(moderation and stats), and **smart replies** (the model needs the last messages).
Real products pick one side: WhatsApp encrypts end to end and has no server-side
search or moderation; Slack and Discord keep messages readable server-side so they
can index, moderate and add features. This project sits on the Slack side of that
trade-off. Making DMs end-to-end encrypted while keeping public channels searchable
is possible, but it is a separate project — not a switch to flip.

## Limits worth knowing

- **No password reset or email verification** — usernames only, so anyone can
  register. Add email + a reset flow before opening it to the public.
- **SQLite is single-node.** Fine for a team or a few thousand users. For multiple
  servers behind a load balancer, move to Postgres and use a shared Socket.IO adapter.
- **Moderation is basic.** Admins can suspend people and delete messages. There is
  no report queue, no message editing and no audit log.
- **Uploads are stored on local disk** (`data/uploads`). On a host with no
  persistent disk they vanish on redeploy; for real media use S3 or Cloudinary.
- **Files are not scanned for malware.** Only the extension is checked.
- **No read receipts or unread badges** — the DM list reorders on new messages but
  does not count them.
- Sessions are stored in the database, so signing out on one device leaves other
  devices signed in.

## Checking a call problem from the user's side

Open `https://your-site/check.html` in the browser that is failing. It checks, on
that device and network, in about ten seconds:

- microphone permission and device
- whether the server has a relay configured
- whether a direct connection (STUN) is allowed
- whether the relay is reachable

It then says plainly what will happen: calls work, calls work only on the same
network, or calls will connect and stay silent until a TURN server is added. This
is the fastest way to tell a microphone problem from a network problem.

## Version handshake

`app.js` carries its own `CLIENT_BUILD`. If it does not match the server's build
stamp, a banner appears and the page reloads once by itself (guarded by
sessionStorage so it cannot loop). This catches the case where the footer shows a
new version while the browser is still running an old bundle.

## Why the browser never runs an old bundle

The build stamp comes from the API, so a cached `app.js` shows a new version
number while running old code — a fix then looks like it did nothing. Static
files are therefore served with `Cache-Control: no-store`, and every deploy
changes the `?v=` on the script and stylesheet tags.

## Health check

`GET /healthz` returns `{"ok":true,"build":"v4.1 · 2026-12-02"}`. The build stamp
is also shown at the bottom of the sidebar, so you can tell which version is running.
