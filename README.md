# Agro Inspo backend

Node API for Agro Inspo. Its data lives in MongoDB when `MONGODB_URI` is set, and in a local SQLite file when it isn’t. Run `npm install` first.

The site lives in a separate repo: [agroinspo-f](https://github.com/dip-six042/agroinspo-f).

## Run locally

Node.js 22.13 or newer.

```bash
cp .env.example .env
npm run seed
npm start
```

The API listens on http://localhost:8787. `npm run dev` restarts it when files change.

`npm run seed` is safe to run again. Existing demo accounts are left in place, and specialist portrait paths are updated.

Demo password for every seeded account: `agroinspo-demo-2026`.

| Email | Role |
| --- | --- |
| `admin@agroinspo.test`, `finance@agroinspo.test` | Admins |
| `olayinka@agroinspo.test` | Farmer |
| `tunde@agroinspo.test` | Enthusiast |
| `folashade@agroinspo.test`, `danladi@agroinspo.test`, `lawal@agroinspo.test`, `chioma@agroinspo.test` | Specialists |
| `agriflow@agroinspo.test` | Verified business |
| `sahel@agroinspo.test` | Business waiting for verification |
| `kemi@agroinspo.test` | Sales staff |

## See the institute site with sample content

`npm run demo` starts the API with sample webinars, articles, e-books and members in `data/demo`. It never reads `.env`, so it can't touch MongoDB, send email or take money. Add `-- --fresh` to start again. Then run `npm run demo` in the frontend folder.

The institute's own routes are in `src/routes/institute.js`; its tables are in `migrations/009_institute.sql`. The API before the institute is kept at the git tag `before-institute`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Start the API |
| `npm run dev` | Start with file watching |
| `npm run seed` | Load demo accounts and sample data |
| `npm test` | API integration tests |

## What stays local

`.env`, `data/` (the SQLite database and private uploads), and `node_modules/` are git-ignored. Copy `.env.example` when setting up a new machine. Set `NODE_ENV=production` before deploying so development verification links and `/api/dev/outbox` stay off.

## Host on Render

`render.yaml` is the production environment. Connect this repo as a Blueprint, or create a web service and paste the same values. The local `.env` stays on localhost and is not what Render runs.

| Variable | Production value |
| --- | --- |
| `NODE_ENV` | `production` |
| `APP_URL` | `https://agroinspo.com` |
| `ALLOWED_ORIGINS` | `https://agroinspo.com,https://www.agroinspo.com,https://agroinspo-f.vercel.app` |
| `API_PUBLIC_URL` | `https://agroinspo-b.onrender.com` |
| `DATABASE_FILE` | `/var/data/agroinspo.db` |
| `UPLOAD_DIR` | `/var/data/uploads` |
| `ADMIN_EMAIL` | set in the Render dashboard, not in git |
| `ADMIN_NAME` | set in the Render dashboard, not in git |
| `ADMIN_PASSWORD` | set in the Render dashboard, at least 12 characters |
| `RESEND_API_KEY` | set in the Render dashboard, not in git |
| `EMAIL_FROM` | `Agro Inspo <no-reply@agroinspo.com>` (domain verified in Resend) |
| `KORA_MODE` | `dummy` until a real Kora account is connected |
| `VIDEO_PROVIDER` | `dummy` until an Agora account is connected |

The service plan is Starter, with a 1 GB disk mounted at `/var/data`. Start command: `npm start`. Render sets `PORT`. Demo seed data is not loaded in production. The first admin is created on startup from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. If the site moves to another domain, change `APP_URL` and add the new origin to `ALLOWED_ORIGINS` (comma-separated, no trailing slashes, no spaces); otherwise sign-up and login fail with `bad_origin`.

## MongoDB

- **How it works.** MongoDB holds everything: one collection per table, uploads in GridFS (`uploads`). The server loads the data into memory when it starts and answers from there. Every change is written to MongoDB, in a transaction, before the reply is sent (`src/mongo.js`).
- **First start.** With an empty MongoDB database, the server copies the SQLite file (`DATABASE_FILE`) and uploads (`UPLOAD_DIR`) into it once. The old files are left as they were.
- **One server at a time.** The newest server to start owns the database; an older one stops saving and answers 503. Run a single instance. For the same reason, use a different `MONGODB_DB` on a laptop (the default is `agroinspo_dev`).
- **Editing in Atlas.** Look as much as you like. Changes made by hand are only picked up after a server restart and may be overwritten before that.
- **Limits.** The data (not the uploads) must fit in the server’s memory. Atlas’s free tier stores 512 MB, uploads included.
- **Tests.** `npm test` uses SQLite. `npm run test:mongo` runs the same tests on a temporary MongoDB, plus restart, outage and takeover tests.
