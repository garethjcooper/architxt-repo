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

- `POST /v1/analyze` — `{ repo, maxBlocks?, depth?: overview|detailed|everything|all, maxFiles?, explain? }`
  → `{ structured, surface, explanation, stats }`
- `POST /v1/cache/clear` — clear the repo cache
- `GET /healthz`

## Configuration (all env vars)

| Env var | Default | Meaning |
|---|---|---|
| `ARCHITXT_REPO_PORT` | `5002` | listen port |
| `ARCHITXT_REPO_LLM` | `0` (off) | `1` enables the explanation pass |
| `ARCHITXT_REPO_LLM_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible base URL |
| `ARCHITXT_REPO_LLM_API_KEY` | — | API key (required when LLM on) |
| `ARCHITXT_REPO_LLM_MODEL` | `gpt-4o-mini` | model |
| `ARCHITXT_REPO_LLM_TEMPERATURE` | `0` | sampling temperature |
| `ARCHITXT_REPO_GIT_TOKEN` | — | token injected into https git remotes |
| `ARCHITXT_REPO_REPOS_CACHE_DIR` | `~/.cache/architxt-repo/repos` | clone cache location |
| `ARCHITXT_REPO_REPOS_FETCH_INTERVAL_MS` | `60000` | re-fetch interval for cached clones |
| `ARCHITXT_REPO_TS_PARSER` | `1` | tree-sitter AST parsing on/off |
| `ARCHITXT_REPO_TS_GRAMMAR_DIR` | bundled | tree-sitter grammar dir override |
| `ARCHITXT_REPO_SYMBOL_CACHE` | `1` | symbol cache on/off |
| `ARCHITXT_REPO_MAX_FACT_LINES` | `400` | cap on fact lines |
| `ARCHITXT_REPO_MAX_FACT_PACKAGES` | `120` | cap on packages shown |
| `ARCHITXT_REPO_MAX_SYMBOL_LINES` | `300` | cap on symbol lines |
| `ARCHITXT_REPO_MAX_README_PROMPT_BYTES` | `8192` | README size cap for LLM prompt |
| `ARCHITXT_REPO_LOG_CONFIG` | `1` | log config report at startup |

## Pipeline

```
repo-read → scanner (tree-sitter AST, 36 langs, regex fallback)
  → deterministic facts (imports incl. dotted/package resolution, symbols, env)
  → grouping (OFK-style folder tree + per-box budget + Louvain folding + more-box)
  → externals (packages, hosts, env-derived services) + callsites
  → report (table)
  → [optional] LLM explanation paragraph
```
