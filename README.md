# Tezkar — Factory Management Platform

Tezkar is a factory management system for a production business: orders and production stages, warehouse stock and transfers, worker wages and payroll, custody and cash, employee attendance, deliveries, and the reports and audits that tie them together. It is a single web application backed by one HTTP API and one PostgreSQL database, and everything runs from this repository.

All production hosting is Railway. The application is delivered as a pnpm monorepo with two deployable services, `api` and `web`, and one database. `main` is the only branch needed to run or host the system.

## What the system covers

| Area | What it does |
| --- | --- |
| Orders and production | Customer orders, production stages, stage assignment to workers, bulk production entry, production closure, reverse coding |
| Warehouse | Products and locations, stock counts, in/out movements, transfers, scrap |
| Payroll | Payroll periods, per-worker items, attendance-based calculation, approval, payment, advances and dues |
| Finance | Accounting periods and expenses, revenue, custody holders, settlements, worker settlements |
| Employees | Employees, users, roles and permissions, shift leaders, machine operations |
| Attendance | Check-in and check-out, manual corrections, shift withdrawals |
| Deliveries and cartons | Delivery officers, carton codes and labels, laser design plans |
| Reports and audit | Financial and production reports, audit log, account health, data transfer inspection |
| System | Backups, maintenance mode, notifications, global search, admin screens |

## Repository layout

```
.
├── apps/
│   ├── api/            Fastify + PostgreSQL HTTP API (TypeScript, ESM)
│   │   ├── src/modules one folder per domain (orders, payroll, warehouse, ...)
│   │   ├── src/db/     pool, migrations, bootstrap, reset helpers
│   │   └── test/       integration tests (node:test, real PostgreSQL)
│   └── web/            Next.js 15 App Router frontend (React 19)
│       ├── app/        one folder per page
│       ├── components/ shared UI
│       └── lib/        API client, caching, formatting, unit tests
├── docs/               architecture, deployment and audit documents
├── docker-compose.yml  local PostgreSQL
├── nixpacks.toml       build settings used by Railway
├── pnpm-workspace.yaml workspace definition
└── package.json        root scripts (dev, build, typecheck, lint, test)
```

## Technology

- Node.js 24, pnpm 10 workspaces
- API: Fastify 5, `pg`, Zod, TypeScript
- Web: Next.js 15 (App Router), React 19, TypeScript
- Database: PostgreSQL (Railway in production, Docker locally)
- CI: GitHub Actions runs lint, typecheck, tests and build on every push

## Run it locally

Prerequisites: Node.js 24, pnpm 10, Docker (or any PostgreSQL 16 instance).

```bash
# 1. Install dependencies
corepack enable
corepack prepare pnpm@10.34.6 --activate
pnpm install --no-frozen-lockfile

# 2. Start PostgreSQL
docker compose up -d postgres

# 3. Configure the API
cp .env.example apps/api/.env

# 4. Create the schema, then seed the first administrator (empty database only)
pnpm --filter @tezkar/api migrate
pnpm --filter @tezkar/api bootstrap

# 5. Run both apps (API on :4000, web on :3000)
pnpm dev
```

The web app proxies every `/api/*` request to the API, so open <http://localhost:3000> and the browser never talks to the API port directly. In development the proxy defaults to `http://localhost:4000`; set `API_PROXY_TARGET` to point it somewhere else.

## Verify before shipping

```bash
pnpm lint
pnpm typecheck
pnpm test        # API integration tests need TEST_DATABASE_URL, web tests run on node:test
pnpm build       # requires API_PROXY_TARGET when building the web app
```

GitHub Actions runs the same four steps on Node 24 against a PostgreSQL 16 service, so a green run is the release gate.

## Deploy to production (Railway)

Everything below is done once. After that, every push to `main` builds and releases both services automatically.

### 1. Project and database

1. Create a Railway project and add a **PostgreSQL** service.
2. Copy its connection string; the API will use it as `DATABASE_URL`.

### 2. API service

1. **New service → Deploy from GitHub repo → this repository**, branch `main`.
2. Settings:
   - Root directory: repository root (`/`), the monorepo shares one pnpm workspace
   - Build command: `pnpm --filter @tezkar/api build`
   - Start command: `pnpm --filter @tezkar/api start`
   - Health check path: `/api/health`
3. Variables:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string from step 1 |
| `API_PORT` | `4000` |
| `WEB_ORIGIN` | public URL of the web service, with `https://` and no trailing slash |
| `SESSION_SECRET` | random string, at least 32 characters |
| `SESSION_COOKIE_SAMESITE` | `lax` |
| `DB_POOL_MAX` | `10` |

### 3. Web service

1. **New service → Deploy from GitHub repo → this repository**, branch `main`.
2. Settings:
   - Root directory: repository root (`/`)
   - Build command: `pnpm --filter @tezkar/web build`
   - Start command: `pnpm --filter @tezkar/web start`
3. Variables:

| Variable | Value |
| --- | --- |
| `API_PROXY_TARGET` | the API service's private address, for example `http://api.railway.internal:4000` |

The web service listens on port `3000` (fixed in its start command), so that is the port to expose for the public domain. `API_PROXY_TARGET` is read at build time and is required for a production build. Do not set `NEXT_PUBLIC_API_URL`: the web service serves the browser and forwards `/api/*` to the API over Railway's private network, so cookies stay same-origin and no CORS setup is needed.

### 4. First release

1. Run the migrations against the new database: `pnpm --filter @tezkar/api migrate` (from the API service shell or any machine with `DATABASE_URL` set).
2. Create the first administrator once, only on an empty database: `pnpm --filter @tezkar/api bootstrap`.
3. Deploy the API, wait for `/api/health` to report the database as `ok`, then deploy the web service.
4. Check: login works and sets the `tezkar_session` cookie, and the app loads data through the web service's `/api/*` path.

For later releases the order is always the same: migrations first, then the API, then the web service. `main` is the branch both services build from.

## Documentation

- `docs/DEPLOYMENT.md` — hosting details, release checks, backup and restore procedure
- `docs/FOUNDATION.md` — platform foundations and conventions
- `docs/CLIENT_RESOURCE_ARCHITECTURE.md` — client resource model
- `docs/system-audit.md`, `docs/system-integration-blueprint.md` — system audit and integration map
- `docs/FRONTEND-ALL-PAGES-AUDIT.md`, `docs/FRONTEND-DESIGN-TOOLKIT.md` — frontend inventory and design rules
