# Doclos - AI Document Automation SaaS

> Project: Document automation SaaS for small businesses and German Mittelstand
> Status: **Backend + Frontend MVP complete; public demo live on Render** (free tier: ~1 min cold start after idle is expected; per-user sample flow — no shared account, cookie sessions + CSRF + rotation, quotas, /readyz)
> Last Updated: 2026-12-20

---

## Project Overview

Doclos automatically processes business documents (invoices, contracts, offers, delivery notes) using OCR and AI to extract structured data for search, validation, and Excel export.

**Target Users:** Small companies, construction firms, service providers, accounting assistants, freelancers in Germany/EU
**Volume:** 50-500 documents per month

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Frontend** | Next.js 15, React, TypeScript, TailwindCSS, shadcn/ui, React Query, React Hook Form, Zod |
| **Backend** | NestJS, TypeScript |
| **Database** | PostgreSQL (Supabase) with JSONB, full-text search |
| **Queue** | Redis + Bull |
| **Storage** | Cloudflare R2 (S3-compatible) |
| **OCR** | Tesseract.js (German/English) |
| **AI** | **GLM-4.5-Flash (Zhipu AI / Z.ai)** - default, with configurable fallback |
| **Workers** | Node.js background workers |
| **Testing** | Jest |
| **Monorepo** | Turborepo |

---

## Project Structure

```
doclos/
├── apps/
│   ├── backend/              # NestJS API ✅ COMPLETE & TESTED
│   │   ├── src/
│   │   │   ├── modules/
│   │   │   │   ├── auth/          # JWT auth, register/login ✅
│   │   │   │   ├── documents/     # Upload, list, validate ✅
│   │   │   │   ├── jobs/          # Job status, audit logs ✅
│   │   │   │   ├── storage/       # S3/R2 storage service ✅
│   │   │   │   ├── ocr/           # Tesseract OCR ✅
│   │   │   │   ├── ai/            # GLM LLM integration ✅
│   │   │   │   ├── search/        # Full-text search ✅
│   │   │   │   └── export/        # Excel export (DE/EN) ✅
│   │   │   ├── database/
│   │   │   │   ├── base.entity.ts ✅
│   │   │   │   ├── migrations/ ✅
│   │   │   │   └── data-source.ts ✅
│   │   │   ├── main.ts ✅
│   │   │   └── app.module.ts ✅
│   │   └── package.json ✅
├── docker/
│   └── docker-compose.yml     # PostgreSQL + Redis ✅
├── documentations/            # Parts 1-9 (architecture) ✅
├── .env (local, gitignored)
├── .env.example ✅
├── turbo.json ✅
├── pnpm-workspace.yaml ✅
├── CLOUD_SETUP.md ✅          # Cloud services setup guide
├── QUICK_START.md ✅
└── CLAUDE.md                  # This file
```

---

## Database Entities (8 tables)

| Entity | Purpose | Status |
|--------|---------|--------|
| `users` | Authentication, OAuth | ✅ Complete |
| `customers` | Companies from documents | ✅ Complete |
| `documents` | Uploaded files, status | ✅ Complete |
| `invoices` | Structured invoice data | ✅ Complete |
| `invoice_items` | Line items | ✅ Complete |
| `jobs` | Background job tracking | ✅ Complete |
| `audit_logs` | GDPR compliance | ✅ Complete |
| `field_extractions` | OCR/LLM results with confidence | ✅ Complete |

---

## API Endpoints (ALL IMPLEMENTED & TESTED)

### Health
- `GET /healthz` - Liveness probe (public, outside the /api/v1 prefix)
- `GET /readyz` - Readiness probe: Postgres/Redis-queue/storage checks, no secrets (public, outside the prefix)

### Demo sample (per-user)
- `POST /api/v1/demo/sample` - Queue the synthetic (no-PII) sample into the caller's tenant (auth; 2/h/IP, 1/day/user)
- `DELETE /api/v1/demo/sample` - Delete only the caller's sample documents

### Account
- `DELETE /api/v1/account` - Self-service account deletion (auth; transactional + storage retry queue)

### Authentication
- `POST /api/v1/auth/register` - User registration
- `POST /api/v1/auth/login` - Email/password login
- `POST /api/v1/auth/refresh` - Refresh token

### Documents
- `POST /api/v1/documents/upload` - Multipart file upload
- `GET /api/v1/documents` - List with pagination (status, company, date filters)
- `GET /api/v1/documents/:id` - Document details with signed URL
- `GET /api/v1/documents/:id/file` - Download original file (signed URL)
- `PATCH /api/v1/documents/:id/validate` - Correct AI-extracted values
- `POST /api/v1/documents/:id/reprocess` - Re-run AI pipeline
- `PATCH /api/v1/documents/:id` - Update document (e.g. archive)
- `DELETE /api/v1/documents/:id` - Delete document + dependents

### Search
- `GET /api/v1/search` - Full-text search (Postgres FTS + ILIKE fallback)

### Jobs
- `GET /api/v1/jobs` - List jobs
- `GET /api/v1/jobs/:id` - Job status with progress
- `DELETE /api/v1/jobs` / `DELETE /api/v1/jobs/:id` - Clear / delete jobs

### Export
- `GET /api/v1/export/:format` - Export invoices (`xlsx`; locale via `?lang=de|en`)
- `GET /api/v1/export/document/:id/:format` - Export a single document

---

## Document Processing Pipeline (IMPLEMENTED)

```
Upload → S3 → Queue → Download → OCR (Tesseract) → Classify (GLM) → Extract (GLM) → Score → Validate → Persist
```

**Document Status Flow:**
`processing` → `parsed` → `needs_validation` → `validated` → `archived`

**Confidence Thresholds:**
- `> 0.85`: Auto-accept → `parsed`
- `0.60 - 0.85`: Manual validation → `needs_validation`
- `< 0.60`: Low confidence → `needs_validation`

---

## GLM AI Integration (Zhipu AI / Z.ai)

**API:** https://open.bigmodel.cn/api/paas/v4

**Models Used:**
- `glm-4.5-flash` - Primary for classification/extraction, with thinking disabled by default
- `glm-4.7-flash` - Optional fallback when configured and available on Z.ai
- `glm-4-plus`, `glm-4-air`, `glm-4-flash`, `glm-4` - Optional / configurable

**Pricing:** ¥0.1 / 1M tokens (glm-4-flash) — effectively free at MVP volume

**Features:**
- Document classification (invoice, contract, offer, delivery_note)
- Structured invoice extraction (all fields with confidence)
- Per-field confidence scoring

---

## OCR Processing (Tesseract.js)

**Languages:** German (deu) + English (eng)

**Pipeline:**
1. Extract embedded text from PDF (fastest)
2. Fallback to OCR for scanned/mixed PDFs
3. Image preprocessing (grayscale, threshold, noise removal)
4. Per-page processing with confidence tracking

**Categories Detected:**
- `text_pdf` - Has embedded text
- `scanned_pdf` - Images only
- `mixed_pdf` - Both text and images
- `image_document` - PNG/JPG/TIFF

---

## Cloud Services Configuration (ALL SET UP ✅)

### Current Configuration

Credentials live in `.env` (gitignored — never commit real secrets). Copy
`.env.example` and fill in your own values for: `DATABASE_URL`, `REDIS_URL`,
`S3_*`, `GLM_API_KEY`, `JWT_SECRET`.

> ⚠️ **Security note:** real credentials were accidentally committed to this
> file (and thus to git history) while the repo was public. They have been
> removed here, but they must be considered compromised — **rotate ALL secrets**
> (Supabase DB password, R2 keys, GLM key, JWT secret) regardless.

### Example Development Services
| Service | Plan | Status |
|---------|-------|--------|
| **Supabase** | 500 MB database | ✅ Connected |
| **Redis** | Local Docker Redis by default | ✅ Supported |
| **Cloudflare R2** | 10 GB storage | ✅ Connected |
| **GLM (Z.ai)** | ¥25 credits | ✅ Ready |

---

## Build & Run

**From project root:**
```bash
# Install dependencies
pnpm install

# Start backend (development mode)
cd apps/backend
pnpm run start:dev
# API: http://localhost:3001/api/v1

# Start frontend (separate terminal)
cd apps/frontend
pnpm run dev
# UI:  http://localhost:3000
```

**Build:**
```bash
cd apps/backend && pnpm run build    # → dist/
cd apps/frontend && pnpm run build   # → .next/
```

**Demo preview (public demo hardening merged 2026-10-15):**
There is **no shared demo account** — every visitor registers an isolated
account and loads the synthetic sample in-product (`POST /api/v1/demo/sample`,
1/day/user; frontend button "Load synthetic sample"; "Reset sample" wipes only
that user's samples). `DEMO_EMAIL`/`DEMO_PASSWORD`/`demo:seed`/`demo:reset`
were removed. Retention for inactive accounts is `DEMO_RETENTION_DAYS`
(off by default). Sessions are HttpOnly cookies (CSRF double-submit), with
refresh rotation + reuse detection; per-user quotas and Redis-backed IP
limits protect GLM/R2; `/readyz` sits next to `/healthz`; render deployment
in `docs/DEPLOYMENT_RENDER.md`, smoke in `scripts/smoke-demo.mjs`.
```bash
pnpm db:migrate     # migrations only — baseline is idempotent
```
Deployment wiring (`BACKEND_ORIGIN` / `NEXT_PUBLIC_API_URL` / `FRONTEND_URL`)
is documented in `.env.example` and QUICK_START.md ("Demo preview deployment").

---

## Coding Standards

- **TypeScript strict mode** with definite assignment assertions (`property!`)
- **ESLint + Prettier** for formatting
- **class-validator** for request validation (global ValidationPipe: whitelist + forbidNonWhitelisted + transform)
- **TypeORM**: a nullable column typed as a union (`string | null`) MUST declare an explicit `@Column({ type: ... })` — the reflected `design:type` of a union is `Object`, which crashes boot with `DataTypeNotSupportedError`
- **Modular architecture** - Each module handles its domain
- **Comments** reference documentation source (e.g., `// Part 4: API Spec`)

---

## Development Workflow

When working on Doclos:

1. Use **Serena plugin** for all file operations (symbol-level tools preferred)
2. Use **AskUserQuestion** for ambiguities before making decisions
3. Break complex tasks into subtasks
4. Track progress using task system
5. Reference documentation in `documentations/` folder (Parts 1-9)
6. **Audit-first discipline** (since 2026-09-22): the audit checklist lives in
   `docs/archive/AUDIT.md` (historical — the 2026-09 audit is closed). Non-trivial
   changes go on a branch; **one finding = one commit** referencing its ID
   (`P0-1`, `H-3`, `U-4`, …); `pnpm exec tsc --noEmit` green after each commit; backend
   must still boot. **Reviews run in-session** (since 2026-12-20, external auditor
   dropped from the discipline): every task is reviewed by a fresh reviewer subagent
   (spec + quality) and the whole branch gets a final review before merge — all
   blockers are closed pre-merge; the user decides when to merge. Then merge
   `--no-ff` and push. New findings get a fresh checklist document instead of
   being fixed drive-by.

---

## Supported Languages

English, German — i18n via **next-intl** with a `?lang=de|en` locale switcher (DE default). Also drives Excel export headers / number / date formats.

---

## Cost Optimization

- GLM-4-Flash: ¥0.1 / 1M tokens (very cost-effective)
- OCR first before LLM (reduces token usage)
- Tesseract OCR (no cost) vs cloud OCR fallback
- Streaming Excel export for large datasets

---

## Key Files

| File | Purpose |
|------|---------|
| `.env` | Local gitignored environment variables |
| `.env.example` | Template with all options documented |
| `CLOUD_SETUP.md` | Guide for cloud services setup |
| `QUICK_START.md` | Quick start guide for local development |
| `turbo.json` | Turborepo configuration |
| `pnpm-workspace.yaml` | pnpm workspace configuration |
