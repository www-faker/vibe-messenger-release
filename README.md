# 💬 Vibe Messenger

<!-- LINK:START -->
🟢 **Vibe Messenger is online:** **[vibe-messenger.vibechat-app.workers.dev](https://vibe-messenger.vibechat-app.workers.dev)**

<sub>Updated automatically 12 Dec 2026, 09:33. The address changes every time the server restarts, so always come here for the latest one.</sub>
<!-- LINK:END -->

<!-- STAGE:START -->
<!-- STAGE:END -->

A real-time messenger: **Node.js + Express** server, plain **HTML, CSS and JavaScript** frontend.
Everything (accounts, messages, photos, videos, profile photos, reviews) is saved on the disk of the computer running the server.

## Features
- Sign up with **email + username + password**; log in with either email or username
- Add friends by username, direct chats, group chats (create, add friends, leave)
- Send, edit and delete messages. You can also press ↑ in an empty message box to edit your last message.
- **Photos & videos**: 📎 button, paste or drag & drop (10 MB photos, 25 MB videos; big photos shrink automatically).
  Several at once become an **album** (2×2 grid, "+N" on the 4th); tap to open a full-screen viewer and swipe / use arrows between them
- **Documents**: PDF, Word, Excel, PowerPoint, OpenDocument, TXT, CSV, MD, RTF, ZIP (25 MB). Checked by content, always downloaded (never opened in the page)
- **Voice messages**: 🎤 button, up to 5 minutes (the app asks for the microphone once)
- **Links** in messages are clickable
- **Media, files & links** of a chat: ⋮ menu → tabs for photos/videos, documents, voice, links
- **Sounds** for new messages (made in the browser, no sound files; can be turned off in Settings)
- **Chat background**: 9 presets or your own photo (Settings → Appearance)
- **Friend search** in the Friends tab
- **Change username** once every 30 days (needs your password); everyone sees the new name live
- **Profile photos**: cropped and scaled to 125×125 px automatically, updated live for everyone
- **Private chat**: a chat with only yourself, pinned at the top
- **Pin chats** to the top (⋮ menu in a chat, or right-click / long-press it in the list), up to 10
- **Archive chats** (same menus): they move into "Archived" at the top and stay quiet (no notifications, sounds or counts)
- **Version + update log**: bottom of the chat list; after an update everyone sees "What's new" once
- **Rate the app** (Settings, or the button in the "Do you enjoy the app?" email); reviews show in the admin center under ⭐ User experience
- **Settings**: change photo, theme, change password (needs the old one), log out, delete account
- **Email confirmation**: new accounts get a link by email and can use the app after opening it
- **Change email** (needs your password + a link sent to the new address; the old address is told)
- **Forgot password**: reset link by email
- **Admin center** (only on the server PC): users, bans, emails, files. See below.
- Every important action asks "Are you sure? (action)" first
- Real-time updates (WebSockets), unread counters, light (navy/white) and dark (dark blue/gray) theme, works on phones

## Run it
Needs Node.js 22.13 or newer.
```bash
npm install
npm start          # or: npm run dev   (restarts automatically when you edit files)
```
Open http://localhost:8787. Settings are in `.env` (see `.env.example`).

## Where the data lives
Everything is in the **`data/`** folder next to `server.js`:

| What | Where |
|---|---|
| Accounts, friends, chats, messages | `data/messenger.db` (SQLite) |
| Photos & videos | `data/uploads/<chat id>/` |
| Profile photos | `data/avatars/<user id>.jpg` |
| Chat backgrounds (own photo) | `data/backgrounds/<user id>.jpg` |
| App reviews | `data/admin/reviews.json` |
| "About me", email confirmed, ban, email settings | `data/profiles/<user id>.json` |
| Admin center: email templates, automatic-email settings, email log | `data/admin/` |
| Login-token secret (if not set in `.env`) | `data/jwt-secret.key` |

**Back up = copy the `data/` folder** (ideally while the server is stopped). Nothing in `data/` is reachable from the internet except through the app's own checks: people can only open photos of chats they're in.

## Put it online with Cloudflare Tunnel (free)
The server runs on your PC; Cloudflare gives it a public HTTPS address, hides your home IP and blocks attacks. Your PC has to stay on for the app to be reachable.

Install `cloudflared` (on Arch: `sudo pacman -S cloudflared`).

**Quick test link** (random address, changes every time):
```bash
cloudflared tunnel --url http://localhost:8787
```

**Permanent address** (needs a domain added to your free Cloudflare account, about $10/year):
```bash
cloudflared tunnel login
cloudflared tunnel create vibe
cloudflared tunnel route dns vibe chat.yourdomain.com
cloudflared tunnel run --url http://localhost:8787 vibe
```
Then set `PUBLIC_URL=https://chat.yourdomain.com` in `.env` and restart. Reset emails use this address.

**Start automatically when the PC boots** (Linux, systemd). Create `~/.config/systemd/user/vibe-messenger.service`:
```ini
[Unit]
Description=Vibe Messenger
After=network-online.target

[Service]
WorkingDirectory=/path/to/Vibe coded messenger
ExecStart=/usr/bin/npm start
Restart=on-failure

[Install]
WantedBy=default.target
```
Then run `systemctl --user enable --now vibe-messenger` and `loginctl enable-linger $USER`.

### Current link on a public GitHub page (automatic)

This code repo is private. A separate **public** repo, [`vibe-messenger-link`](https://github.com/www-faker/vibe-messenger-link),
holds only a README with the current address: share that page.

`npm run online` writes the new address there every time it starts ("offline" when you stop it with Ctrl+C)
and sets that repo's **Website** field. It edits only the lines between the LINK:START and LINK:END markers (stage: STAGE:START/END).
- Set the repo in `.env`: `GITHUB_REPO=www-faker/vibe-messenger-link` (turn it off with `GITHUB_LINK=off`)
- Needs the GitHub tool logged in once: `sudo pacman -S github-cli` and `gh auth login`

### A link that never changes (recommended)

A quick tunnel gets a new random `*.trycloudflare.com` address on every restart. To get one fixed link
(free, on `*.workers.dev`) that always forwards to the current address:

```bash
npx wrangler login      # once: log in to Cloudflare in your browser
npm run setup-link      # once: publishes the forwarding Worker and fills LINK_URL / LINK_SECRET / PUBLIC_URL in .env
npm run online          # every time: starts the server + tunnel and points the link at the new address
npm run online:dev      # same, but the server restarts by itself when you edit the code
```

- Share `LINK_URL`. Visitors are forwarded (path included, e.g. `/reset-password`) to the current tunnel.
- When the server is off (Ctrl+C), the link shows an "offline" page that retries every 20 seconds.
- If the tunnel drops, `npm run online` starts a new one and updates the link by itself.
- Only your PC can change where the link points (it needs `LINK_SECRET` from `.env`).
- The Worker lives in `redirect-worker/`.

## Stage and release (Raspberry Pi)
| | GitHub repo (code + its link at the top) | Runs on |
|---|---|---|
| **Stage** (testing) | [vibe-messenger-stage](https://github.com/www-faker/vibe-messenger-stage) (private) | this PC: `npm run online:dev` (test link) or `npm run dev` (only this PC) |
| **Release** | [vibe-messenger-release](https://github.com/www-faker/vibe-messenger-release) (public) | the Raspberry Pi, online through Cloudflare |

The code goes to the Pi over SSH (git remote `release` = `vibepi:vibe-messenger.git`). Each server puts its code
and its current link on its GitHub repo by itself (one extra "link" commit on top, replaced on every update).

Work and test on the PC, commit, then:
```bash
npm run apk            # the app for the new version (dist/VibeMessenger.apk)
npm run release        # tags it, sends it to the Pi over SSH, updates and restarts it there
```
**Versions:** `changelog.json` (newest first) holds every version and its "What's new" text; `package.json` has the
same version. Before a release, add the new version at the top (e.g. 1.34.0 → 1.35.0) with its changes and `"date": null`.
`npm run release` refuses an already-released version or an app built for another version, stamps the date, commits it
and tags `v<version>`.

**Stage app ("Vibe Stage")** — a separate test app (orange icon) next to the normal one, opening the stage server:
```bash
npm run stage-online   # this PC's stage server + its permanent stage link (https://vibe-messenger-stage.vibechat-app.workers.dev)
npm run apk:stage      # builds dist/VibeStage.apk; the stage site offers it in Settings ("Stage test app")
```
The stage link is a second Cloudflare Worker (`vibe-messenger-stage`, same code as the main one, `LINK_KEY=stage`);
`STAGE_LINK_URL` / `STAGE_LINK_SECRET` are in this PC's `.env`. The stage app needs the Firebase Android app
`app.vibechat.messenger.stage` in `android/app/google-services.json`.
On the Pi the messenger is the user service `vibe-messenger` (file: `deploy/vibe-messenger.service`, in `~/.config/systemd/user/`; starts at boot, restarts if it crashes):
`ssh vibepi 'systemctl --user status vibe-messenger'` · logs: `ssh vibepi 'journalctl --user -u vibe-messenger -f'`.
Both links are on `vibe-messenger-link`: the Pi writes the main one (with a deploy key that can only write to that repo), the PC writes the "test version" one (`LINK_BLOCK=STAGE` in its `.env`).
Admin center of the Pi: `npm run pi-admin`, then open http://localhost:8789.

## Android app
`npm run apk` builds `dist/VibeMessenger.apk` (no Android Studio needed: Android SDK in `~/.local/android-sdk`,
JDK 21 in `~/.local/jdk-21`). The app opens the permanent link full screen, so it always reaches the current server;
messenger pages stay in the app, other links open in the browser. 📎 asks "Photos & videos" (Android's photo picker,
with Google Photos) or "Files & documents"; Back closes the top thing (photo, menu, chat…), at the list press it twice to exit; offline screen.
Code: `android/`. Signing key: `~/.local/share/vibe-messenger/` (keep it: updates must be signed with the same key).

## Notifications (Android app)

The app shows a notification for every new message, even when it's closed (Firebase Cloud Messaging).
One-time setup:

1. https://console.firebase.google.com → **Add project** (Google Analytics not needed).
2. In the project: **Add app → Android**, package name `app.vibechat.messenger`.
   Download `google-services.json` and put it in `android/app/` (it is not committed).
3. Project settings → **Service accounts** → **Generate new private key**. Copy that file to the Pi
   (e.g. `~/firebase-service-account.json`, `chmod 600`) and add to the Pi's `.env`:
   `FIREBASE_SERVICE_ACCOUNT=/home/maks/firebase-service-account.json`. Never commit it.
4. `npm run apk` and `npm run release`, then install the new app on the phone.

The server prints `App push: Firebase (<project>) ✓` at startup when it's set up.

## Admin center
A separate page that only works **on the server PC**: http://localhost:8788 (it listens on `127.0.0.1` only and refuses anything coming through the tunnel).

- **Dashboard**: users, verified, banned, active today, with the phone app, messages, files, emails sent
- **Users**: search, filter, details (friends, friend requests, chats, message counts, photos, About me, last seen, emails sent). Message texts stay private.
  Actions: create user, ban/unban with a reason, delete, set password, send password-reset email, change email, mark verified, resend confirmation, log out everywhere, remove photo / About me
- **Emails**: write an email or pick a template and send it to one person, picked people or everyone (`{username}` and `{email}` are filled in). Templates editor, email log.
  **Automatic**: welcome email when someone confirms their email, and a "Do you enjoy the app?" email N days after sign-up (once per person; people can turn it off in Settings)
- **Phone app**: the Users list shows 📱 for people with the Android app (filters "Has the app" / "No app"). Each user's page shows their phones: model, Android version, app version (marked "Old" if a newer build is in `dist/`), whether notifications are allowed, last opened
- **🔔 Phone notifications**: send a notification (title + text, not a chat message) to one person ("🔔 Send to phone" on their page) or to every phone with the app; sent ones are listed (`data/admin/notices.json`). Needs `FIREBASE_SERVICE_ACCOUNT`. Older apps show it only while the app is closed
- **Files**: all photos, videos, voice messages and documents with chat, sender and size; open or delete (deletes the message too), unused files, profile photos, and every link shared in chats

Login is set in `.env` (only a salted hash of the password is stored). Change it with:
```bash
npm run admin-password
```
`ADMIN_PORT` changes the port, `ADMIN_DISABLED=1` turns the admin center off.

## Password-reset emails
Any SMTP provider works; you only fill in `SMTP_*` in `.env` and restart. Without it, reset links are printed in the server terminal (fine for testing).

**Gmail (recommended to start: free, no domain needed, ~500 emails/day)**
1. Turn on 2-Step Verification on your Google account.
2. Go to https://myaccount.google.com/apppasswords and create an app password (16 letters).
3. In `.env`:
   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USER=you@gmail.com
   SMTP_PASS=abcdabcdabcdabcd
   MAIL_FROM=Vibe Messenger <you@gmail.com>
   ```
   Use a separate Gmail account for the app if you don't want your personal address on these emails.

**Once you own a domain:** use **Brevo** (300 emails/day free) or **Resend** (3,000/month free). Emails then come from `noreply@yourdomain.com` and land in spam less often. Both give you SMTP settings for the same `.env` fields.

When the server starts it says `Email: connected ✓` if the login works.

## Security
| Protection | How |
|---|---|
| Passwords | PBKDF2-SHA256 with 600,000 iterations and a random salt. Older hashes are upgraded automatically on login. 8+ chars with a letter and a number. |
| Login | **JWT** access token (15 min) in an `HttpOnly` cookie + refresh token (30 days, rotated on every use, stored hashed). Reusing an old refresh token ends that session everywhere. |
| Cookies | `HttpOnly`, `SameSite=Strict`, `Secure` + `__Host-`/`__Secure-` names over HTTPS |
| CSRF | SameSite cookies + Origin / Sec-Fetch-Site checks + allowed body types only |
| Brute force & spam | Rate limits on logins (per account & IP), sign-ups, reset emails, messages, uploads, friend requests |
| XSS | Text always rendered as text; strict Content-Security-Policy (helmet) |
| Uploads | File type checked from the real bytes (renamed scripts refused), size limits, random file names, served only to chat members with `nosniff` |
| Password reset | Signed link, 30 minutes, works once; same answer whether or not the email exists; links always use `PUBLIC_URL` (can't be redirected); logs out other sessions |
| Email confirmation | Signed link (24 h) tied to the current address; the app is locked until it's confirmed. Email changes need the password + a link to the new address. |
| Admin center | Separate server on `127.0.0.1` only, Host/Origin checks, hashed password, lockout after 5 wrong logins, 8-hour session |
| Delete account | Needs your password; removes profile, messages, files, review, friendships and sessions |
| Network | Listens only on `127.0.0.1` by default; Cloudflare Tunnel adds HTTPS + DDoS protection |

Messages are not end-to-end encrypted: whoever controls the server PC can read the database.

## Project layout
```
server.js              Express app, security headers, startup
src/config.js          settings & limits (.env)
src/db.js              SQLite (data/messenger.db)
src/security.js        passwords, JWT, cookies, rate limits, file checks
src/realtime.js        WebSockets (live updates)
src/mailer.js          reset emails (nodemailer / SMTP)
src/files.js           photos, videos, avatars on disk
src/reviews.js         app reviews ("Rate the app")
src/chat-data.js       shared chat/message helpers
src/routes/*.js        API: auth, account, social (friends + chats), messages, reviews
src/user-state.js      per-user flags (verified, banned, About me…) in data/profiles/
src/account-actions.js shared account actions (used by the app and the admin center)
src/auto-emails.js     email templates, welcome / feedback emails, email log
src/admin/             admin center server + API (127.0.0.1 only)
admin/                 admin center website
public/                the website (index.html, style.css, app.js)
scripts/migrate-from-wrangler.js   one-time import from the old Cloudflare version
old-cloudflare-version/            the previous Cloudflare Workers backend (not used)
```
