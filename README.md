# kernel-sdk-api

Cloudflare Worker that serves the Kernel SDK API.

## Endpoints

| Method | Path                        |
| ------ | --------------------------- |
| GET    | `/api/health`               |
| POST   | `/api/identify-user`        |
| POST   | `/api/update-user`          |
| POST   | `/api/merge-users`          |
| POST   | `/api/send-event`           |
| POST   | `/api/send-error`           |
| POST   | `/api/send-appsflyer-event` |
| POST   | `/api/device-check`         |
| POST   | `/api/attribution-config`   |

Any other path returns `404`, any other method returns `405`. Every response is JSON with a fixed header set.

## Configuration

| Name           | Kind   | Required | Description                                             |
| -------------- | ------ | -------- | ------------------------------------------------------- |
| `ORIGIN`       | secret | yes      | Base URL requests are forwarded to.                     |
| `REDACT_TERMS` | secret | no       | Comma-separated terms masked out of every response body. |

Never put these values in `wrangler.toml`, source code or commit messages.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in ORIGIN
npm run dev
```

`.dev.vars` is git-ignored.

## Deployment (GitHub Actions)

Every push to `main` type-checks and deploys via `.github/workflows/deploy.yml`.

Repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN` – token with the "Edit Cloudflare Workers" template
- `CLOUDFLARE_ACCOUNT_ID`
- `ORIGIN` – uploaded to the Worker as a secret on every deploy

Optional, set once from a terminal (persists across deploys):

```bash
npx wrangler secret put REDACT_TERMS
```

The Worker is served on `https://sdk.kerneldijital.com` (custom domain, see `routes` in `wrangler.toml`). The `kerneldijital.com` zone must be in the same Cloudflare account. The `workers.dev` subdomain and preview URLs are disabled.
