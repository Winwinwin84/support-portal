# Project Tech Stack

**Project:** `support-portal` (v1.0.0) — Multi-Tenant Customer Support & Service Traceability Portal

## Overview

| Layer | Technology | Version / Spec | Notes |
|---|---|---|---|
| **Runtime** | Node.js | `>=18` (`node:20-alpine` in Docker) | Single-process application (`src/server.js`) |
| **Web Framework** | Express | `^4.21.2` | Server-rendered app; no frontend build step |
| **View Engine / UI** | EJS + Vanilla CSS | `^3.1.10` | Templates in `src/views/`; styles in `src/public/css/style.css` |
| **Database** | SQLite (`better-sqlite3`) | `^13.2.0` | WAL mode, foreign keys enabled, schema in `src/schema.sql` |
| **Session Store** | `express-session` + SQLite | `^1.18.1` | Custom SQLite store (`src/lib/session-store.js`) in `sessions` table |
| **Authentication** | Node.js `crypto` (`scrypt`) | Built-in | Role (`customer`, `staff`, `is_admin`) & tenant (`company_id`) scoping in `src/middleware/auth.js` |
| **File Uploads** | `multer` | `^2.5.0` | Disk storage (`src/lib/upload.js`), 25 MB/file limit |
| **PDF Generation** | `pdfkit` | `^0.17.1` | A4 service reports & ticket list exports (`src/lib/pdf.js`) |
| **Email / SMTP** | `nodemailer` | `^10.6.2` | Settings-driven SMTP relay (`src/lib/mailer.js`) |
| **Job Scheduling** | `node-cron` | `^4.6.0` | Daily open-ticket digest (`src/cron.js`, default `0 1 * * *`) |
| **Containerization** | Docker & Docker Compose | `node:20-alpine` | `Dockerfile` & `docker-compose.yml` with `/data` and `/attachments` volumes |

## Scripts & Tooling

Defined in `package.json`:
- `npm start`: `node src/server.js`
- `npm run dev`: `node --watch src/server.js`
- Smoke tests in `test/`: `test/smoke.js`, `test/cleanup-smoke.js`

## Architecture & Directory Layout

```text
support-portal/
├── Dockerfile              # node:20-alpine + python3/make/g++ for native better-sqlite3 build
├── docker-compose.yml      # Port 3000, env config, ./data and ./attachments volumes
├── package.json
├── test/                   # Smoke test scripts
└── src/
    ├── server.js           # Express bootstrap, middleware, routes, error handling
    ├── config.js           # Environment-driven configuration
    ├── db.js               # SQLite connection, WAL mode, migrations, admin/settings seeding
    ├── schema.sql          # Relational schema (companies, users, projects, tickets, work_logs, etc.)
    ├── cron.js             # Scheduled digest runner
    ├── lib/                # Core utilities (helpers, tickets, upload, mailer, digest, pdf, session-store)
    ├── middleware/         # Auth & tenant-scoping guards
    ├── routes/             # Express routers (auth, portal, staff, admin, tickets)
    ├── views/              # EJS templates (admin, portal, staff, tickets, partials)
    └── public/             # Static assets (CSS)
```

## Database & Storage

- **SQLite (`better-sqlite3`)**: Single-file database (`portal.db` in `DATA_DIR`) running in `WAL` mode with `foreign_keys = ON`.
- **Core Tables**: `companies`, `users`, `projects`, `project_fields`, `project_digest_emails`, `tickets`, `ticket_seq`, `ticket_field_values`, `work_logs`, `attachments`, `settings`, `audit_log`, `sessions`.
- **Attachments**: Stored on disk under `ATTACHMENTS_DIR` (configurable in Admin settings or Docker volume `./attachments:/attachments`) with metadata in the `attachments` table.
