# Hisaab API (server)

Node.js + Express API with PostgreSQL and PDF reports for the Hisaab mobile app (v2.0).

## Run locally

```bash
npm install
cp .env.example .env     # set DATABASE_URL and JWT_SECRET
npm run migrate          # creates tables and functions (safe to re-run)
npm run seed             # optional demo data: login 9999999999 / PIN 1234
npm start                # http://0.0.0.0:4000, check /health
```

## Deploy on Render

**Option A, Blueprint (easiest):** in Render choose **New → Blueprint**, pick this repo.
`render.yaml` creates the web service and a PostgreSQL database, wires `DATABASE_URL`,
generates `JWT_SECRET`, and runs migrations on every start.

**Option B, manual web service:**
- Build command: `npm install`
- Start command: `npm run migrate && npm start`
- Health check path: `/health`
- Environment: `DATABASE_URL` (Render Postgres *Internal* URL), `JWT_SECRET` (long random string).
  If you use the *External* database URL instead, also set `DATABASE_SSL=true`.

Then set the app's server address to your Render URL, e.g. `https://hisaab-api.onrender.com`
(`EXPO_PUBLIC_API_URL` in `mobile/.env`, or Settings inside the app).

Note: free Render services sleep after inactivity, so the first request can take ~30-50 seconds.
