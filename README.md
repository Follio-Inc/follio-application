# Follio — Own your first impression

<div align="center">

![Follio Logo](public/logo/follio-logo-full.png)

**Your Follio. One link.**

[Demo](https://follio.app) · [MCP](#mcp-integration) · [Resume agents](#multi-agent-resume-system) · [Developer Platform](#developer-platform) · [Architecture](#architecture) · [Contributing](CONTRIBUTING.md)

</div>

---

## What Follio is

Follio is the thing you share to connect. You capture your data once — by uploading a resume, connecting GitHub, or editing directly — and Follio renders your page with your contact, resume, and work behind a single URL.

| Surface    | URL                  | Purpose                                                       |
| ---------- | -------------------- | ------------------------------------------------------------- |
| **Follio** | `/u/[handle]`        | The first impression. Call, email, save to contacts.          |
| **Resume** | `/u/[handle]/resume` | Traditional ATS-friendly document. Printable and exportable.  |
| **Work**   | `/u/[handle]/work`   | Visual showcase of selected work (when portfolio is enabled). |

Visitors land on the Follio. Resume and work are doors off that card, not competing homepages.

## Core loop

```
Capture (once)  →  Curate (review what AI made)  →  Share (one Follio)
```

Every feature serves this loop. If something doesn't, it shouldn't exist.

---

## How Follio uses AI

<img src="docs/images/multi-agent-mcp-diagram.png" alt="Resume agents and MCP, at a glance" width="760">

_Conceptual diagram, not a screenshot._

Two entry points over one engine: the in-app **AI Resume Assistant**, and an **MCP
server** that lets an assistant such as Claude work on the same resumes from outside
Follio.

---

## MCP integration

Follio exposes a Model Context Protocol server at **`/api/mcp`**
([`app/api/mcp/route.ts`](app/api/mcp/route.ts)), built on the official
`@modelcontextprotocol/server` SDK. It speaks the 2026-07-28 revision as well as the
earlier handshake revisions.

**Connecting Claude.** The server advertises itself at
`/.well-known/oauth-authorization-server` and
`/.well-known/oauth-protected-resource/api/mcp`. A host registers itself dynamically,
the user approves the request on Follio's own consent screen at `/oauth/authorize`,
and the host exchanges the code for a token. Granted connections are listed, labelled
and revocable under **Settings → AI Assistants**.

**Scopes.** `follio.read` (list, read, download, analyse), `follio.draft` (propose
drafts, rewrites and line edits) and `follio.apply` (write to the resume, rename,
delete). Every tool declares the scope it needs, and a request naming no scope Follio
recognises is granted read only.

**Tools.** Resume listing and reading, creating and cloning, line-level edits with
undo, draft proposals, and the analysis and rewrite workflows below. The current set
is [`lib/mcp/tools.ts`](lib/mcp/tools.ts) — it grows, so treat that file as the list
rather than any count written down elsewhere.

**MCP Apps.** A tool with a richer representation carries a `_meta.ui.resourceUri`
pointing at an interactive page the host renders in a sandboxed iframe — `list_resumes`
serves `ui://follio/resume-list.html`. Pages are bundled by `npm run build:mcp-apps`,
which `npm run dev` and `npm run build` run for you.

---

## Multi-agent resume system

<img src="docs/images/resume-assistant-modes.png" alt="AI Resume Assistant modes" width="700">

Four read-only analyses and a rewrite flow, available in the resume builder and over
MCP. Set `FOLLIO_MULTI_AGENT_ENABLED="true"` to route both through the orchestrator
instead of the older single-agent path.

**Orchestration.** [`orchestrator.agent.ts`](services/agents/resume/orchestrator.agent.ts)
owns no analysis of its own — each of its tools is a whole agent, with its own
instructions, tool loop, output schema and budget:

| Agent                 | Responsibility                                            |
| --------------------- | --------------------------------------------------------- |
| `resume-evaluation`   | Structure, writing quality and quantification findings    |
| `resume-jd-match`     | Scores the resume against a pasted posting                |
| `resume-rewrite`      | Writes bullet-level revision proposals                    |
| `resume-verification` | Checks each proposal against the resume, can send it back |

It decides which specialists to run and whether a rewrite needs another round. It does
**not** decide what the numbers are: every figure and proposal in the report is copied
off a shared blackboard written by the specialist that produced it, and the revision
loop is bounded in code rather than by the prompt.

**Analysis modes.** `general`, `jd` (job description) and `role`, plus a `keywords`
focus that runs as a job-description analysis with a keyword-only report.

<img src="docs/images/resume-analysis-results.png" alt="Resume analysis results" width="440">

**Keyword matching.** [`keywords.ts`](services/ai/evaluate/keywords.ts) extracts what a
posting actually asks for — multi-word phrases, acronyms and degrees, camelCase
identifiers, a curated technology lexicon and named products — then reports which are
present on the resume and which are missing. Job-title words such as _Senior_ or
_Engineer_ are excluded so they cannot surface as missing skills. Target-role analysis
compares against the profiles in [`lib/role-profiles/`](lib/role-profiles/).

**Verified rewriting.** No agent writes to a resume. The rewrite agent proposes, the
verification agent checks each proposal against the source text, and you review the
batch one suggestion at a time. Approving records your decision; the resume changes
only when you press Apply.

<img src="docs/images/resume-rewrite-review.png" alt="Reviewing a verified rewrite proposal" width="460">

**Cost control.** Runs are metered per user by a durable reservation table under a
Postgres advisory lock ([`lib/agent-rate-limit/`](lib/agent-rate-limit/)) — five units
per ten minutes, shared between the web app and MCP, where a single-agent run costs 1,
a multi-agent analysis 2 and a verified rewrite 3.

---

## Developer Platform

A role-gated internal console at `/admin/platform` — **Overview**, **Labs**, **Tests**,
**Drift** — for whether Follio is healthy, what is covered by tests, and where the
coverage map and the repository have drifted apart.

**Coverage map.** [`coverage-map/map.ts`](_admin-panel/platform/coverage-map/map.ts) is
the hand-maintained source of truth: each feature declares its `codeLocations`,
`unitTests`, Live QA `pathways`, feature `flag`, `aiStages` and `prismaModels`. Nothing
here infers ownership from filenames.

**Source scanning and dependency mapping.** `npm run platform:scan` walks the
repository and checks it against the map — the route and API surface, the TypeScript
import graph and the reachability classes computed over it, test files, Prisma models,
feature flags and AI stages. `npm run platform:watch` runs it continuously.

**Test inventory and execution.** The Tests tab lists every test file and Live QA
pathway, grouped by the feature the map says it covers — an inventory, not results.
One category at a time can be run from there through Vitest's JSON reporter, with
per-test outcomes and timings.

<img src="docs/images/developer-platform-tests.png" alt="Developer Platform test inventory and a category run" width="700">

---

## Drift Intelligence

Three distinct things, kept separate on purpose.

**Drift detection** is the scan's own verdict on where the coverage map and the
repository disagree. Findings are grouped by how seriously to read them, and each group
records whether it is a term in the scan's pass/fail result:

| Severity        | Meaning                                                       |
| --------------- | ------------------------------------------------------------- |
| `contradiction` | Map and repository disagree — these fail the scan             |
| `inconsistency` | The map or catalog points at something that is not there      |
| `gap`           | Something real that nothing claims — recorded, never a defect |

**Change analysis** is a separate read-only view over the latest commit, a branch
comparison or your uncommitted work. It resolves each changed path to the feature that
owns it, that feature's declared unit tests and its Live QA pathways; a changed file
the map does not claim is reported as **unmapped** rather than guessed at. It fetches
nothing, checks out nothing and recommends nothing.

<img src="docs/images/drift-change-intelligence.png" alt="Change and test intelligence panels" width="760">

**Review-only proposals.** For actionable drift findings the Platform drafts a
coverage-map edit, or a test file with its suggested path and the placeholders it
deliberately leaves for a person to fill in. Nothing is applied — a proposal describes
an edit a human makes by hand. Files the scan proves nothing reaches can be
quarantined; deleting one needs a second request with the original path typed back,
and both steps leave an audit record.

---

## Project structure

```
follio-app/
├── app/
│   ├── page.tsx                      # Marketing landing (anonymous) / redirect to /dashboard (authed)
│   ├── (dashboard)/                  # Authenticated workspace
│   │   ├── dashboard/                # Home — live Follio + share
│   │   ├── builder/                  # Profile editor (the canonical data)
│   │   ├── resumes/                  # List of all your sites/profiles
│   │   ├── data-sources/             # LinkedIn, GitHub, resume upload
│   │   ├── share/                    # Share controls and tokens
│   │   └── settings/                 # Account
│   ├── u/[handle]/                   # Public Follio
│   │   ├── page.tsx                  # Follio (the share URL)
│   │   ├── resume/page.tsx           # Resume view
│   │   ├── work/page.tsx             # Work / portfolio view
│   │   └── views/                    # View components
│   ├── api/                          # All API routes
│   ├── admin/                        # Admin dashboard (role-gated)
│   └── onboarding/                   # First-run flow
├── components/
│   ├── site-header.tsx               # The unified Follio/Portfolio/Resume switcher (slim chrome)
│   ├── profile-navbar.tsx            # Legacy top bar (still used by the Links viewer)
│   ├── landing-page.tsx              # Marketing landing
│   └── ui/                           # shadcn/ui primitives
├── services/                         # Business logic (one file per domain)
│   ├── agents/                       # Resume, portfolio and parsing agents
│   └── ai/                           # Evaluation, keyword extraction
├── lib/
│   ├── mcp/                          # MCP server, tools, MCP Apps pages
│   ├── ai-connector/                 # OAuth scopes, connector constants
│   ├── agent-rate-limit/             # Durable per-user run quota
│   └── ...                           # Utilities, db client, validations, errors
├── _admin-panel/platform/            # Developer Platform: scan, tests, drift
├── prisma/                           # Schema + migrations
├── types/                            # TypeScript types
├── docs/                             # Architecture and setup notes
└── __tests__/                        # Vitest tests
```

---

## Quick start

### Prerequisites

- Node.js 26
- PostgreSQL 15+
- npm 11+

### Setup

```bash
git clone <repo>
cd follio-app
# Optional if you use nvm/fnm/Volta: switch to the repo's Node version first
# nvm use
npm install

cp .env.example .env.local  # fill in values (see below)
ln -s .env.local .env       # Prisma CLI reads .env

docker-compose up -d              # start Postgres
npm run db:migrate                # apply schema
npm run db:seed                   # optional seed data

npm run dev                       # http://localhost:3000
```

If you are using a hosted Postgres database such as Neon for local development,
you can skip `docker-compose up -d` and point `DATABASE_URL` / `DIRECT_URL` at
that remote database instead.

### Environment variables

```env
# Database
DATABASE_URL="postgresql://user:password@localhost:5432/follio"

# Clerk auth
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="pk_test_..."
CLERK_SECRET_KEY="sk_test_..."
NEXT_PUBLIC_CLERK_SIGN_IN_URL="/sign-in"
NEXT_PUBLIC_CLERK_SIGN_UP_URL="/sign-up"
NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL="/dashboard"
NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL="/onboarding"

# Public URL (controls subdomain vs path-based public URLs)
NEXT_PUBLIC_APP_URL="http://localhost:3000"
NEXT_PUBLIC_ROOT_DOMAIN="follio.me"
NEXT_PUBLIC_SUBDOMAIN_ENABLED="false"

# Optional integrations
GITHUB_CLIENT_ID=""
GITHUB_CLIENT_SECRET=""
OPENAI_API_KEY=""

# Resume analysis engine
# Routes resume analysis and rewrites through the multi-agent orchestrator
# instead of the single-agent path. Unset means false. Server-only on purpose.
FOLLIO_MULTI_AGENT_ENABLED="true"
```

See [`.env.example`](.env.example) for the full list and the reasoning behind each
value.

---

## Architecture

### Tech stack

| Layer      | Choice                         |
| ---------- | ------------------------------ |
| Framework  | Next.js 15 (App Router, RSC)   |
| Language   | TypeScript (strict)            |
| Styling    | Tailwind CSS + shadcn/ui       |
| Database   | PostgreSQL via Prisma          |
| Auth       | Clerk                          |
| AI         | OpenAI (GPT-4o + GPT-4o-mini)  |
| Agents     | In-repo runtime (`lib/agents`) |
| Connectors | MCP over OAuth 2.1             |
| Animations | Framer Motion                  |
| Validation | Zod                            |
| Tests      | Vitest                         |

### Data model

The canonical Profile is the single source of truth. The three public views are pure projections of the same data — there is no separate "resume document" or "portfolio document" stored independently.

**Profile** owns:

- `ContactInfo` — email, phone, location
- `WorkExperience[]`, `Education[]`, `Skill[]` (+ `SkillGroup[]`), `Project[]`
- `Award[]`, `Certification[]`, `BlogPost[]`, `YouTubeVideo[]`
- `Link[]` — social and external profiles
- `ProfilePhoto[]` — gallery
- `ProfileSection[]` — controls visibility/order of sections in the editor

Each item carries its **source** (`MANUAL`, `GITHUB`, `LINKEDIN`, `RESUME_IMPORT`, `API`) so multi-source merges can preserve provenance.

### The AI pipeline (Portfolio view)

The Portfolio view is generated by a multi-stage AI pipeline that turns raw profile data into curated copy + section configuration. The pipeline is documented in detail in [`docs/IMPORT_ARCHITECTURE.md`](docs/IMPORT_ARCHITECTURE.md) and the in-repo memory file `/.copilot/memory/repo/portfolio-architecture.md`.

Stages: **Profile understanding → evidence extraction → strategy → narrative → design brief → validation**.

The Resume view is rendered directly from the Profile (no AI needed). The Follio view uses a lightweight algorithmic "snap" computation, optionally upgraded by a single AI pass (see `services/snap-view.service.ts`).

### Visibility model

Each surface has its own visibility independently:

- Profile `status` — controls the Follio (`PUBLIC` / `PRIVATE` / `DRAFT`)
- `portfolioVisibility` — controls Work
- `resumeVisibility` — controls Resume

Work and resume settings: `PUBLIC`, `UNLISTED` (link-only, not indexed), `PRIVATE` (owner-only).

Share tokens (`ShareToken`) can grant time-limited or view-count-limited access. A token can be scoped to a single view via `allowedView`.

### URL conventions

Two url shapes are supported, controlled by `NEXT_PUBLIC_SUBDOMAIN_ENABLED`:

| Subdomain mode | Follio                     | Resume                       | Work                            |
| -------------- | -------------------------- | ---------------------------- | ------------------------------- |
| **Off** (dev)  | `/u/handle`                | `/u/handle/resume`           | `/u/handle/work`                |
| **On** (prod)  | `https://handle.follio.me` | `https://follio.me/username` | `https://handle.follio.me/work` |

Helpers in [`lib/url.ts`](lib/url.ts):

- `getFollioUrl(handle)` / `getFollioPath(handle)`
- `getResumeUrl(handle)` / `getResumePath(handle)`
- `getPortfolioUrl(handle)` / `getPortfolioPath(handle)` — Work

Use the `*Url` variants for OG tags, share buttons, and external links. Use the `*Path` variants for `<Link>` and `redirect()`.

### Export formats

| Endpoint                    | Format      | Use case        |
| --------------------------- | ----------- | --------------- |
| `/api/export/[handle]/json` | JSON Resume | Machine parsing |
| `/api/export/[handle]/text` | Plain text  | ATS systems     |
| `/api/export/[handle]/pdf`  | PDF (HTML)  | Human reading   |

---

## Engineering principles

These are non-negotiable. They are enforced by code review.

1. **One source of truth.** The Profile owns the data. Views read it; they do not own a copy.
2. **No magic strings.** Every URL, route, or noun goes through a helper or constant.
3. **Visibility at the boundary.** Public-page server components check visibility before rendering, never the view components themselves.
4. **No workarounds.** Fix the root cause. If the right fix means refactoring, refactor.
5. **Type-safe at the edges.** API payloads and external inputs go through Zod (`lib/validations.ts`) before hitting business logic.
6. **Errors are typed.** Use the helpers in `lib/errors.ts`. Never throw raw strings.

For the full set, see [`.github/copilot-instructions.md`](.github/copilot-instructions.md).

---

## Testing

```bash
npm run test              # Vitest watch mode
npm run test:run          # one-shot
npm run test:coverage     # coverage report
npm run validate          # typecheck + lint + tests

npm run platform:scan     # coverage map vs. repository drift scan
npm run live-qa           # Playwright pathways (needs `live-qa:install` once)
```

Tests live in `__tests__/` and cover services, parsers, and pure utilities. UI components are not unit-tested by default — they're exercised through end-to-end flows.

---

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). The short version: small commits, conventional messages, no broken tests, follow the engineering principles above.

---

## License

Private — not yet open-sourced.
