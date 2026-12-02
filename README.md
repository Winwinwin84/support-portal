# Multi-Tenant Customer Support & Service Traceability Portal

A self-hosted, lightweight ticketing system for an industrial automation engineering company.
External clients get full visibility and traceability into support requests; internal engineers
get a full work-log / service-report workflow. Designed for an on-prem server or NAS, exposed
through a reverse proxy.

---

## 1 · Recommended Tech Stack

| Concern | Choice | Why |
|---|---|---|
| Runtime | **Node.js ≥ 18** (single process) | One service to run, trivially Dockerised |
| Web framework | **Express 4** + **EJS** server-rendered views | No build step, no SPA toolchain, easy for in-house maintenance |
| Database | **SQLite (better-sqlite3, WAL mode)** | Zero-maintenance, single-file backup to NAS; swap to PostgreSQL only if you outgrow a single writer |
| Sessions | **express-session** + tiny SQLite store | Survives restarts, no Redis dependency |
| Auth | scrypt password hashing (Node `crypto`), role + tenant scoping in middleware | No native bcrypt build issues |
| Uploads | **multer** (disk storage → configurable NAS folder), 25 MB/file, 10 files max | Validated on client *and* server |
| PDF | **pdfkit** | Print-ready A4 service reports + list exports, no headless Chrome needed |
| Email | **nodemailer** | Any internal SMTP relay, no external API |
| Scheduler | **node-cron** — `0 1 * * *` | Daily 01:00 open-ticket digest |
| Deployment | **Docker Compose** (or bare `npm start`) with volume mounts | `./data` (DB) + `./attachments` (NAS mount) |

---

## 2 · Database Schema

```
companies ──┬──< projects ──┬──< project_fields          (dynamic form definitions,
            │                ├──< project_digest_emails    select options stored as JSON)
            │                └──< tickets ──┬──< ticket_field_values
            │                               ├──< work_logs               (audit trail)
            └──< users (customers)          └──< attachments
users (staff, is_admin flag)  ←── assignee_id / created_by / author_id
settings (key/value) · audit_log · sessions · ticket_seq (TKT-YYYY-#### counter)
```

Key tables (full DDL in `src/schema.sql`):

- **users** — `user_id` (independent login ID, e.g. `CUST-1042`), unique `email`, `password_hash`
  (scrypt), `role ∈ {customer, staff}`, `is_admin`, `company_id` (customers only), `active`.
- **projects** — bound to exactly one `company_id` (tenant binding).
- **project_fields** — dynamic per-project form fields:
  ```json
  { "id": 7, "project_id": 3, "label": "Severity", "type": "select",
    "options": ["Low", "Medium", "High"], "required": 1, "sort_order": 3 }
  ```
  `type ∈ text | textarea | date | select` (options = JSON array string).
- **tickets** — `ticket_no` (`TKT-2026-0042`), `project_id`, denormalised `company_id`
  (fast tenant filtering), `status ∈ Open | In Progress | Pending Customer | Resolved | Closed`,
  `assignee_id`, `issued_at`, `updated_at`.
- **ticket_field_values** — answers per ticket per dynamic field.
- **work_logs** — chronological audit trail: `action`, `work_done`, `internal_note`,
  `visibility ∈ customer | internal`.
- **attachments** — metadata rows; bytes live under the configurable NAS root, randomised stored names.

---

## 3 · Project Folder Structure

```
support-portal/
├── docker-compose.yml          # volumes: ./data (SQLite), ./attachments (NAS)
├── Dockerfile
├── package.json
├── data/                       # portal.db (WAL) — created at first start
├── attachments/                # upload root (reconfigurable in Admin → Settings)
└── src/
    ├── server.js               # Express bootstrap, session, routing, error handling
    ├── config.js               # env-driven config (PORT, DATA_DIR, ADMIN_*, …)
    ├── cron.js                 # node-cron 01:00 daily digest job
    ├── db.js                   # better-sqlite3 open, WAL, schema, admin seed
    ├── schema.sql
    ├── lib/
    │   ├── helpers.js          # scrypt, settings, ticket numbering, CSV, formatting
    │   ├── tickets.js          # shared query/filter/create/log logic
    │   ├── upload.js           # multer disk storage → NAS dir, 25 MB limit
    │   ├── mailer.js           # nodemailer wrapper (settings-driven SMTP)
    │   ├── digest.js           # HTML daily digest builder + dispatcher
    │   ├── pdf.js              # A4 service report + ticket-list PDFs (pdfkit)
    │   └── session-store.js    # SQLite session store
    ├── middleware/auth.js      # role + tenant guards (customer/staff/admin)
    ├── routes/
    │   ├── auth.js             # landing page, 3 entry-point logins, logout
    │   ├── admin.js            # companies, projects, form builder, users, CSV import, settings, audit
    │   ├── portal.js           # customer dashboard, new ticket, exports (tenant-scoped)
    │   ├── staff.js            # engineering board, log-for-customer, exports
    │   └── tickets.js          # ticket detail, work logs, attachments, PDF report
    ├── views/                  # EJS (Scandinavian warm-minimal theme in public/css)
    └── public/css/style.css
```

---

## 4 · Run It

### Docker (recommended)
```bash
cd support-portal
# edit docker-compose.yml: SESSION_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD, volume paths
docker compose up -d --build
# app on http://<server>:3000  → put behind your reverse proxy (custom URL + port)
```
Back up `./data/` (SQLite WAL files) and `./attachments/` to the NAS — that is the entire state.
To store attachments on a NAS share, mount it and point `./attachments` (or the
`attachments_dir` setting in the Admin UI) at the mount.

### Bare metal
```bash
npm install
set SESSION_SECRET=long-random-string   # (export on Linux)
npm start                               # http://localhost:3000
```

### First login
A default admin is seeded on first start: **admin@local / admin123**
(override with `ADMIN_EMAIL` / `ADMIN_PASSWORD` env vars **before first start** — change it after login).

---

## 5 · Feature Map

| Area | Route | Notes |
|---|---|---|
| Landing (3 login tabs) | `/` | Customer / Engineering / Admin entry points; no company lists anywhere |
| Customer Portal | `/portal` | Company auto-resolved from account; projects filtered to own company; dynamic fields; 25 MB multi-file uploads; CSV/PDF export of filtered list |
| Engineering Portal | `/staff` | All-company board with Company/Project/Status/Engineer/Date filters; log tickets on behalf of customers; create projects; CSV/PDF export |
| Ticket / Service Report | `/tickets/:id` | Formal report layout: metadata, problem statement, dynamic field values, chronological audit trail, image previews + downloads, **Export Service Report (PDF)** (A4, print-ready). Internal notes visible to staff only |
| Admin Console | `/admin` | Companies · Projects · per-project **dynamic form builder** · digest recipient lists · user CRUD · **CSV bulk import** (template, validation preview, duplicate/error report) · SMTP/NAS/branding settings · test email & **Send Test Digest Now** · audit log |
| Daily digest | cron `0 1 * * *` | Groups open tickets (`Open`/`In Progress`/`Pending Customer`) per project, emails each project's recipient list, logs dispatch to `audit_log` |

### Security model
- Customers are scoped by `company_id` on **every** query (routes ignore/reject foreign tenant IDs).
- Login identifier is `User ID` or `email` — never a company picker.
- Session cookies are `httpOnly` + `sameSite=lax`; passwords scrypt-hashed; uploads get randomised
  names and path-traversal-safe downloads; role middleware guards `/portal`, `/staff`, `/admin`.
- Admin = staff account with `is_admin = 1` (usable from the Admin tab or the staff tab).

### Notes for production
- Set a strong `SESSION_SECRET`; terminate TLS at your reverse proxy and forward `X-Forwarded-Proto`.
- The 25 MB limit is enforced client-side (JS) and server-side (multer). If your reverse proxy has a
  smaller body-size limit (e.g. nginx `client_max_body_size`), raise it to ≥ 260 MB for 10-file uploads.
