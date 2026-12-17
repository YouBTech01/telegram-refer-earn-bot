<p align="center"><img src="docs/visuals/banner.svg" alt="Refer & Earn Bot" width="100%"></p>

A minimal **Telegram Refer & Earn bot** with a fully configurable admin panel: referral rewards, lifetime commission, an immutable coin ledger and UPI withdrawal management.

Built with **Node.js · Express · Telegraf · SQLite**. No frontend build step and no `.env` file. Everything is configured from the admin panel.

## Features

- **Mandatory channel join** with a recheck button (`getChatMember`).
- **Inline-keyboard only** menu: Refer & Earn, Wallet, Payment Request, Help & Support.
- **25-coin referral reward** and **10% lifetime commission** (both configurable, fractional coins supported).
- **Wallet** with ₹ value (100 coins = ₹1), conversion table and masked UPI ID.
- **Withdrawals**: coins are reserved on request, refunded on reject or cancel, with Pending / Approved / Paid / Rejected statuses.
- **Admin panel**: dashboard, users (search, block, **edit coins**), referral tree and suspicious-activity detection, payments, bot settings, editable bot texts, backup and restore, activity logs.
- **Security**: bcrypt password-only login, sessions, CSRF protection, login rate limiting, encrypted bot token, immutable ledger, atomic transactions.

<p align="center"><img src="docs/visuals/bot-screens.svg" alt="Bot screens" width="100%"></p>

## How rewards work

<p align="center"><img src="docs/visuals/referral-flow.svg" alt="Referral flow" width="100%"></p>

<p align="center"><img src="docs/visuals/rewards-graph.svg" alt="Coins earned vs referrals" width="100%"></p>

<p align="center"><img src="docs/visuals/coin-rates.svg" alt="Coin conversion" width="100%"></p>

## Withdrawals

<p align="center"><img src="docs/visuals/withdrawal-flow.svg" alt="Withdrawal lifecycle" width="100%"></p>

## Architecture

<p align="center"><img src="docs/visuals/architecture.svg" alt="Architecture" width="100%"></p>

```
server.js          entry point
bot/               Telegraf handlers, keyboards, referral engine
admin/             REST API, auth, CSRF, rate limiting
services/          ledger, withdrawals, settings, secrets, backup, money, audit
database/          SQLite connection + schema.sql
public/            admin panel (HTML, CSS, JS)
config/            defaults.json (settings and bot texts)
scripts/           test-logic.js, reset-password.js
```

## Admin panel

| Dashboard | Users |
|---|---|
| ![Dashboard](docs/screenshots/dashboard.png) | ![Users](docs/screenshots/users.png) |
| **Payments** | **User profile** |
| ![Payments](docs/screenshots/payments.png) | ![User profile](docs/screenshots/user-profile.png) |
| **Referrals** | **Bot settings** |
| ![Referrals](docs/screenshots/referrals.png) | ![Settings](docs/screenshots/settings.png) |

<p align="center"><img src="docs/screenshots/mobile-dashboard.png" alt="Mobile dashboard" width="260"></p>

> Screenshots use generated demo data.

## Quick start

```bash
npm install
npm start
```

On first start an initial admin password is printed to the console and saved to `data/INITIAL_ADMIN_PASSWORD.txt`. Open `http://localhost:3000`, log in and change it in **Bot Settings**.

Then in **Bot Settings** enter your bot token, channel link and support contact, make the bot an **administrator** of the channel, and click **Save & Start bot**.

```bash
npm test                              # financial and security logic tests
npm run reset-password "NewPass123"   # reset the admin password
```

## cPanel deployment (Node.js Application Manager)

1. Upload the project **without** `node_modules/` and `data/` to a folder outside `public_html`.
2. **Setup Node.js App → Create**: Node 18.17+ (20.x recommended), Production, application root = your folder, URL = a subdomain root, startup file = `server.js`.
3. Click **Run NPM Install**, then **Restart**.
4. Read the initial password from `data/INITIAL_ADMIN_PASSWORD.txt`, log in and change it.
5. Configure the bot in **Bot Settings**. For **Webhook** mode (recommended on cPanel) open **Advanced settings**, choose Webhook and enter your public `https://` URL.
6. Health check: `GET /healthz`.

## Data and secrets

All runtime data (database, backups, encryption key, session key) lives in `data/`, which is git-ignored. The bot token is stored encrypted and is never sent to the browser.
