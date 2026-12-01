# Chat

A real-time chat app: channels, direct messages, message history and accounts.
One Node process, one SQLite file, no external services to sign up for.

## What it does

- **Accounts** — sign up and sign in with a username and password. Passwords are
  hashed with bcrypt; sessions are random tokens in an HttpOnly cookie, valid 30 days.
- **Channels** — three starter channels (`#general`, `#random`, `#help`) and a `+`
  button to create more. New channels appear in everyone's sidebar immediately.
- **Direct messages** — click `+` under Direct messages, pick a person. A DM is
  visible only to the two people in it, enforced on the server for both reading and sending.
- **Live delivery** — Socket.IO. Messages, new channels, new DMs, typing indicators
  and the online list all update without a reload.
- **History** — every message is stored in SQLite and the last 100 load when you open a conversation.
- **Safe rendering** — messages are inserted with `textContent`, so typed HTML or
  script tags show up as plain text and never run.
- **Mobile** — the sidebar becomes a slide-out drawer under 760px.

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

Tested on Node 22, 24 and 26. `better-sqlite3` v13 is pinned deliberately: v11 and
earlier have no prebuilt binary for Node 24+, so `npm install` tries to compile
from source and fails on a machine without build tools.

Behind HTTPS (any real host), the session cookie is marked `Secure` automatically
from the `X-Forwarded-Proto` header.

## Files

```
server.js          HTTP routes, session auth, Socket.IO events, access checks
db.js              schema, prepared statements, starter channels
public/index.html  sign-in card and app shell
public/app.js      client state, rendering, socket wiring
public/styles.css  styling, including the mobile drawer
test.js            API + realtime test suite
ui-test.js         browser test suite (two users, screenshots in shots/)
Dockerfile         multi-stage build with a /data volume
render.yaml        Render blueprint with a persistent disk
```

## Limits worth knowing

- **No password reset or email verification** — usernames only, so anyone can
  register. Add email + a reset flow before opening it to the public.
- **SQLite is single-node.** Fine for a team or a few thousand users. For multiple
  servers behind a load balancer, move to Postgres and use a shared Socket.IO adapter.
- **No moderation tools.** Anyone can create a channel; there is no delete, ban or report.
- **No file uploads** — text only.
- **No read receipts or unread badges** — the DM list reorders on new messages but
  does not count them.
- Sessions are stored in the database, so signing out on one device leaves other
  devices signed in.

## Health check

`GET /healthz` returns `{"ok":true,"build":"v1.1 · 2026-11-30"}`. The build stamp
is also shown at the bottom of the sidebar, so you can tell which version is running.
