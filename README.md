# Automated Vehicle Regional Readiness Index (AV-RRI)

[![Docker image](https://github.com/imiq-project/av-readiness/actions/workflows/docker-build.yml/badge.svg)](https://github.com/imiq-project/av-readiness/actions/workflows/docker-build.yml)

AV-RRI is a web-based assessment of regional readiness for automated vehicles. This repository contains the assessment site and a small Node.js server that accepts submissions, stores them in SQLite, and serves map and administration features.

The server has no npm dependencies and requires Node.js 22.5 or later. Docker is the recommended way to run it.

## Run with Docker

The GitHub Actions workflow builds and publishes the image to GitHub Container Registry (GHCR) when changes are pushed to `main`. It also rebuilds the image weekly to pick up the latest Node.js base image.

```sh
docker pull ghcr.io/imiq-project/av-readiness:latest
docker run -d \
  --name av-rri \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v av-rri-data:/data \
  ghcr.io/imiq-project/av-readiness:latest
```

Open [http://localhost:3000](http://localhost:3000). The named volume keeps submissions in `/data/submissions.db` when the container is replaced or upgraded.

If GHCR requires authentication for the package, sign in with a GitHub token that has `read:packages` access before pulling the image.

## Run from source

Clone the repository and build the image locally:

```sh
git clone https://github.com/imiq-project/av-readiness.git
cd av-readiness
docker compose up --build
```

With the included Compose configuration, the service is available at [http://localhost:7000/av-readiness/](http://localhost:7000/av-readiness/). Put `SUBMIT_KEY`, `ADMIN_USER` and `ADMIN_PASS_HASH` in a `.env` file next to `compose.yml`. Compose creates a persistent volume for the SQLite database. Stop the service with `docker compose down`; the volume and its data are retained.

## Configuration

The server reads configuration from environment variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | Listening port inside the container. Defaults to `3000`. |
| `SUBMIT_KEY` | Optional key required by the submission endpoint. Set this for deployments that accept submissions. It must match the key in the assessment page's `CONFIG.submitUrl`. |
| `BASE_PATH` | URL path prefix, such as `/av-readiness`, when the reverse proxy passes the prefix through to the app. Leave unset if the proxy strips the prefix. |
| `ADMIN_USER` | Optional admin-console username. Defaults to `smartauto`. |
| `ADMIN_PASS_HASH` | Enables the admin console when set. Generate credentials with `node admin_setup.js <username>`. |
| `ADMIN_TOTP` | Optional TOTP secret for an additional admin sign-in factor. |
| `MAIL_KEY` | Optional key (32 bytes, base64) that encrypts the mail password stored by the console. Without it the server creates `mail.key` in the data directory. |
| `DATA_DIR` | Where the server keeps `submissions.db`, `map_overrides.json` and `mail.key`. Defaults to `/data` if that exists, otherwise the app folder. |

For a self-hosted deployment, configure the assessment page's `CONFIG.submitUrl` to point to that deployment's `/submit` endpoint, with the matching `SUBMIT_KEY` if one is set. Rebuild the image after changing the page.

For production, keep the service behind an HTTPS reverse proxy and do not expose the admin console without setting up its credentials. Store the database volume in a location covered by your backup policy.

## Application routes

- `/` serves the assessment.
- `/map.html` serves the public map preview; full map data requires an access code.
- `/admin` serves the administration console when enabled.
- `POST /submit` accepts assessment submissions.

Runtime data is stored in `/data`: `submissions.db`, `mail.key` (created when a mail account is entered in the console) and `map_overrides.json`. All three must survive a container rebuild; without `mail.key` the stored mail password can no longer be decrypted and has to be entered again. The CI workflow builds and publishes the application image; it does not export the runtime database.

## Docker image tags

The workflow builds on pushes to `main`, pull requests, and every Monday at 06:00 UTC. Pull requests only build; pushes to `main` and scheduled runs publish:

- `ghcr.io/imiq-project/av-readiness:latest`
- `ghcr.io/imiq-project/av-readiness:main`
- `ghcr.io/imiq-project/av-readiness:sha-<commit>`
