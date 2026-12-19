# architxt-repo

Deterministic repository → architecture service for architxt. The graph
(nodes, edges, groups, externals) is a **pure function of repo HEAD** — no
LLM involved. An optional LLM pass adds a one-paragraph explanation and is
**off by default**.

## Run

```
ARCHITXT_REPO_PORT=5002 npm start
```

## LLM (optional)

| Env var | Default | Meaning |
|---|---|---|
| `ARCHITXT_REPO_LLM` | `0` (off) | `1` enables the explanation pass |
| `ARCHITXT_REPO_LLM_BASE_URL` | — | OpenAI-compatible base URL |
| `ARCHITXT_REPO_LLM_API_KEY` | — | API key (required when LLM on) |
| `ARCHITXT_REPO_LLM_MODEL` | `gpt-4o-mini` | model |
| `ARCHITXT_REPO_LLM_TEMPERATURE` | `0` | sampling temperature |

With the LLM off, `POST /v1/analyze` returns the full deterministic report
with `explanation: null`.

## API

- `POST /v1/analyze` — `{ repo, maxBlocks?, depth?: overview|detailed|everything, explain? }`
  → `{ structured, surface, explanation, ... }`
- `POST /v1/cache/clear` — clear the repo cache
- `GET /healthz`

## Pipeline

```
repo-read → scanner (tree-sitter AST, 36 langs, regex fallback)
  → deterministic facts (imports incl. dotted/package resolution, symbols, env)
  → grouping (OFK-style folder tree + per-box budget + Louvain folding + more-box)
  → externals (packages, hosts, env-derived services) + callsites
  → report (table)
  → [optional] LLM explanation paragraph
```
