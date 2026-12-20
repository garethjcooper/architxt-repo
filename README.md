# architxt-repo

Deterministic repository → **architectural building blocks** service for
architxt. The block list and part↔block relationships are a **pure function
of repo HEAD** — no LLM involved. An optional LLM pass adds a one-paragraph
explanation and is **off by default**.

## What it detects

Blocks are classified from four concordance signals — imports, connection-string
schemes, env keys, and deploy-manifest images. Two or more agreeing signals →
`confirmed`; a single signal stays `candidate`.

| Kind | Examples |
|---|---|
| `web-server` | Express, Fastify, NestJS, Next.js, FastAPI, Django, Flask, Gin, Spring, ASP.NET |
| `database` | PostgreSQL, MySQL, MongoDB, SQLite, SQL Server, DynamoDB, Cassandra, Neo4j, ClickHouse, SQL-via-ORM |
| `cache` | Redis (cache-flavoured env keys) |
| `queue` | BullMQ, Celery, RabbitMQ, Kafka |
| `container` | one per compose service (image, ports, source file) |
| `storage` | file uploads (multer/busboy), AWS S3 / MinIO |
| `search` | Elasticsearch |
| `auth` | Passport, JWT, OAuth/OIDC (Keycloak…), password hashing |
| `external-service` | known SaaS vendors via consumed URL hosts + SDK (Stripe, OpenAI, Anthropic, Supabase, SendGrid, AWS, …) |
| `daemon` | cron/workers (node-cron, Celery, BullMQ workers) — candidate only |

Edges are only emitted when the target is a classified block — unclassified
packages (lodash, react, …) never create edges.

## Run

```
ARCHITXT_REPO_PORT=5002 npm start
```

## API

- `POST /v1/analyze` — `{ repo, maxFiles?, explain? }`
  → `{ structured, surface, blocks, edges, explanation, stats }`
  - `structured`: markdown with `## Blocks`, `## Relationships`, `## Surface` tables
  - `surface`: `{ routes: string[], consumedHosts: [...] }` (unchanged contract)
  - `stats`: `{ files, imports, blocks, edges, ms, head }`
- `POST /v1/cache/clear` → `{ ok: true }`
- `GET /healthz` → `{ ok: true }`

## LLM (optional)

| Env var | Default | Meaning |
|---|---|---|
| `ARCHITXT_REPO_LLM` | `0` (off) | `1` enables the explanation pass |
| `ARCHITXT_REPO_LLM_BASE_URL` | — | OpenAI-compatible base URL |
| `ARCHITXT_REPO_LLM_API_KEY` | — | API key (required when LLM on) |
| `ARCHITXT_REPO_LLM_MODEL` | `gpt-4o-mini` | model |
| `ARCHITXT_REPO_LLM_TEMPERATURE` | `0` | sampling temperature |

With the LLM off, `POST /v1/analyze` returns the full deterministic report
with `explanation: null`. The LLM never decides structure.

## Test

```
npm test
```
