# Put.io File Downloader

<div align="center">
    <img src="logo.svg" width="150" height="150" alt="putio-downloader logo" />
</div>

<div align="center">

![build](https://github.com/jmugliston/putio-downloader/actions/workflows/ci.yml/badge.svg) [![release](https://img.shields.io/github/v/release/jmugliston/putio-downloader)](https://github.com/jmugliston/putio-downloader/pkgs/container/putio-downloader) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

</div>

A small service that receives file callbacks (webhooks) from [put.io](https://put.io) and downloads the finished transfers to a local directory. It can also check put.io on a schedule.

Callbacks can arrive at any time, but downloads are queued and fetched one at a time. Each item is downloaded into a staging directory (`INCOMPLETE_DIR`, by default `DOWNLOAD_DIR/.incomplete`, or `/data/incomplete` in Docker) and moved into `DOWNLOAD_DIR` in one atomic step once it is complete, so other tools never see partial files.

A failed download is retried with backoff (30 s, 2 min, 8 min by default), resuming partly downloaded files rather than starting again. Each file's size and CRC32 checksum are checked against put.io before the item is moved into place, so a truncated or corrupted download is never treated as finished; a file that fails the check is downloaded again.

```mermaid
flowchart TD
    A("Transfer finishes on put.io") -->|POST /file callback| B
    S("DOWNLOAD_SCHEDULE (optional)") -->|items not yet downloaded| B
    B[Queue item] --> C
    C["Download file(s) to INCOMPLETE_DIR"] --> D
    D[Move into DOWNLOAD_DIR] --> E
    E["Delete from put.io (optional)"] --> F(Done)
```

## API

| Method | Path           | Auth | Description                                                          |
| ------ | -------------- | ---- | -------------------------------------------------------------------- |
| GET    | `/`            | –    | Returns `Put.io downloader API`                                      |
| GET    | `/healthcheck` | –    | Liveness check, returns `{"ok":true}`                                |
| POST   | `/file`        | ✔ \* | Queues a download. Body `file_id=<id>` (form) or `{"file_id": <id>}` |

`POST /file` replies `{"received":true}` immediately. An item that is already queued, or already present in `DOWNLOAD_DIR`, is skipped. A missing or invalid `file_id` returns `400`.

\* Only when `API_TOKEN` is set: a missing or wrong token returns `401`.

## Configuration

Set these as environment variables (see [`.env.example`](.env.example)). Invalid values stop the app at startup with a list of every problem.

| Variable                             | Default                    | Description                                                                                                                  |
| ------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `PUTIO_TOKEN`                        | _(required)_               | put.io OAuth token                                                                                                           |
| `DOWNLOAD_DIR`                       | `./download`               | Where finished downloads go (`/data/download` in Docker)                                                                     |
| `INCOMPLETE_DIR`                     | `DOWNLOAD_DIR/.incomplete` | Staging directory for in-progress downloads (`/data/incomplete` in Docker). Must be on the same filesystem as `DOWNLOAD_DIR` |
| `DELETE_REMOTE_FILES_AFTER_DOWNLOAD` | `false`                    | Delete the item from put.io once it has downloaded                                                                           |
| `DOWNLOAD_RETRIES`                   | `3`                        | Extra attempts after a failed download (`0`–`10`; `0` disables retries)                                                      |
| `DOWNLOAD_SCHEDULE`                  | _(off)_                    | Cron expression; also downloads root items not yet in `DOWNLOAD_DIR`, e.g. `0 * * * *`. Also runs once at startup            |
| `API_TOKEN`                          | _(off)_                    | Token required on `/file` (32+ characters). Strongly recommended                                                             |
| `PORT`                               | `3000`                     | HTTP port. In Docker, keep `3000` and change the host side of `-p` instead                                                   |
| `LOG_LEVEL`                          | `info`                     | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                               |
| `UMASK`                              | _(process default)_        | Octal file creation mask, e.g. `002` for group-writable files (see [permissions](#file-ownership-and-permissions))           |

### put.io callback

Set the callback URL at https://app.put.io/settings/callback-url. put.io can't send headers, so pass the token in the query string:

```
https://your-host/file?token=<API_TOKEN>
```

Generate a token with `openssl rand -hex 32`. Other clients can send `Authorization: Bearer <token>` instead. The token is redacted from logs, but it is sent in clear text over plain HTTP: expose the service through a reverse proxy with TLS.

Test a callback by hand:

```sh
curl -X POST "localhost:3000/file?token=$API_TOKEN" -d "file_id=<the-file-id>"
```

### Watched folders (FileBot, etc.)

In Docker this works out of the box: partial files go to `/data/incomplete`, next to `/data/download` rather than inside it, so point the watcher at the `download` folder only.

Outside Docker the default staging folder is `DOWNLOAD_DIR/.incomplete`. Being hidden is enough for tools that scan the download folder (Sonarr, Plex), but a tool that _watches_ it, such as FileBot's watcher, still reacts to every write inside `.incomplete` and runs repeatedly while a download is in progress. Put the staging directory next to the download folder instead:

```sh
DOWNLOAD_DIR=/data/download
INCOMPLETE_DIR=/data/incomplete
```

Both must be on the same filesystem so the final move is atomic; the app refuses to start otherwise. A partial item left by a crash is replaced when that item is downloaded again.

## Run locally

Requires Node.js 24 or later (TypeScript runs natively, there is no build step) and pnpm.

```sh
pnpm install
cp .env.example .env   # then edit it
pnpm dev
```

`pnpm dev` loads `.env` and restarts on changes; `pnpm start` runs without either and reads only the real environment. Other scripts: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format` (checks formatting; `pnpm exec prettier --write .` fixes it).

## Docker

Images are published for `linux/amd64` and `linux/arm64`, with SBOM and provenance attestations. The container runs as UID 1000 and keeps everything in one volume, `/data`: finished downloads in `/data/download` and partial files in `/data/incomplete`. Mount a directory that UID 1000 can write to, as one volume (not `download` and `incomplete` separately, or the final move can't be atomic), and don't set `DOWNLOAD_DIR` or `INCOMPLETE_DIR` in `.env` for Docker. Pin to the major version so you only get compatible updates:

```sh
mkdir -p data
docker run -d --name putio-downloader \
  --env-file .env \
  --volume "$PWD/data:/data" \
  -p 3000:3000 \
  --restart unless-stopped \
  ghcr.io/jmugliston/putio-downloader:4
```

Images used to be published to Docker Hub as `atheius/putio-downloader`. That image is no longer updated, so switch to the one above.

Or build and run with Docker Compose:

```sh
docker compose up -d --build
```

The Compose file publishes the port on `127.0.0.1` only (put your reverse proxy in front of it) and runs the container read-only with all capabilities dropped.

On shutdown (`SIGTERM`/`SIGINT`) the download in progress (or a retry waiting to run) is stopped and its partial files are removed. Queued items are not kept: re-send the callback, or set `DOWNLOAD_SCHEDULE`, which runs once at startup and picks them up again.

### File ownership and permissions

Files are created by the container's user, UID/GID `1000` by default. To match the owner of an existing media folder, run as that user instead; the mounted directory must be writable by it:

```sh
docker run --user 1001:1001 ...
```

or in Compose, `user: "1001:1001"`. `PUID`/`PGID` variables aren't supported: the container never starts as root, so it can't switch user itself.

If other apps (Plex, Sonarr, Radarr) share a group with this user and need to move or delete the downloads, set `UMASK=002` so files and folders are created group-writable.

## Upgrading from v3

v4 changes only the Docker image. The app and its settings are unchanged, and nothing changes when running outside Docker.

- **The volume is now `/data` instead of `/download`.** Finished downloads go to `/data/download` and partial files to `/data/incomplete`. Mount a parent directory at `/data` and move your existing downloads into a `download` folder inside it, so they aren't downloaded again:

  ```sh
  mkdir -p data && mv download data/download
  docker run ... --volume "$PWD/data:/data" ... ghcr.io/jmugliston/putio-downloader:4
  ```

- **If you set `DOWNLOAD_DIR` and `INCOMPLETE_DIR` to sibling folders** (for a folder watcher such as FileBot), mount their parent at `/data`. If they're named `download` and `incomplete` you can drop both variables. Otherwise keep them; Docker no longer creates an unused `/download` volume.
- **Tags** are now `4`, `4.x`, `4.x.y` and `latest`. `:3` keeps working but gets no further updates.

## Upgrading from v2

v3 is a TypeScript rewrite with a few breaking changes:

- **Renamed variables.** `ACCESS_TOKEN` is now `PUTIO_TOKEN`. `DOWNLOAD_SCHEDULE_ENABLED` and `DOWNLOAD_SCHEDULE_CRON` are replaced by one `DOWNLOAD_SCHEDULE` (unset = off). The old names stop the app with a hint.
- **`PROCESSING_DIR` is now `INCOMPLETE_DIR`.** It defaults to `DOWNLOAD_DIR/.incomplete` and must be on the same filesystem as `DOWNLOAD_DIR` (finished items are moved, not copied). The old name stops the app with a hint.
- **Direct downloads.** Files are downloaded as they are on put.io instead of through a put.io zip, so there is no zip-creation wait.
- **Scheduled runs skip existing items.** Root items already in `DOWNLOAD_DIR` are not downloaded again.
- **Optional callback token.** Set `API_TOKEN` and add `?token=…` to the put.io callback URL.
- **Docker:** the volume is now `/download` (previously whatever `DOWNLOAD_DIR` pointed at), the container runs as UID 1000, and tags are `3`, `3.x`, `3.x.y` and `latest` (no `v` prefix).
- **Strict configuration.** Invalid values stop the app at startup instead of falling back to defaults. `NODE_ENV` is no longer used.
- **Logs** are JSON (pipe through `pino-pretty` if you want them human-readable).
- **Node.js 24+** is required when running outside Docker.
