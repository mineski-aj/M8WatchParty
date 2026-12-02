# API Proxy Dashboard

Node server that fetches data from an upstream API, hides the API key server-side, caches responses, and renders them as an HTML dashboard (table + bar chart). No dependencies.

```
Browser → GET /api/data → server.js → upstream API (with key) → cached JSON → public/index.html
```

## Run locally

    npm start        # http://localhost:3000

## Point it at your API (env vars)

| Var | Default | Purpose |
|---|---|---|
| `UPSTREAM_URL` | CoinLore demo | Full upstream endpoint |
| `UPSTREAM_API_KEY` | – | Secret key, never sent to the browser |
| `UPSTREAM_AUTH_HEADER` | `Authorization` | Header carrying the key (e.g. `X-API-Key`) |
| `UPSTREAM_AUTH_PREFIX` | `Bearer ` | Prefix before the key (`""` for raw) |
| `DATA_PATH` | `data` | Dot path to the array in the JSON (`""` = root) |
| `CACHE_TTL_SECONDS` | `30` | Upstream cache lifetime |
| `DASHBOARD_TITLE` | `API Dashboard` | Page title |

The dashboard auto-detects columns and lets you pick label/value columns for the chart.

## Deploy on Render

1. Push this folder to a GitHub repo.
2. Render → New → Blueprint → select the repo (reads `render.yaml`).
3. Set `UPSTREAM_URL`, `DATA_PATH`, and `UPSTREAM_API_KEY` in the service's Environment tab.

Note: Render's free plan sleeps after inactivity, so the first request can be slow.
