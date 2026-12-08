# syntax=docker/dockerfile:1

# Node Active LTS; runs the TypeScript sources directly (native type stripping).
# Both stages are pinned by digest for reproducible builds; Dependabot updates them.

# ---- deps: install production dependencies only ----------------------------
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
# Exact pnpm version from package.json's "packageManager" field. --ignore-scripts
# stops dependency install scripts running during the build (none are needed).
RUN npm install -g "$(node -p "require('./package.json').packageManager")" \
    && pnpm install --prod --frozen-lockfile --ignore-scripts

# ---- runtime -----------------------------------------------------------------
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

ENV NODE_ENV=production
# Finished items and partial files sit side by side in one volume, so the
# final move is atomic and folder watchers on /data/download never see partials.
ENV DOWNLOAD_DIR=/data/download
ENV INCOMPLETE_DIR=/data/incomplete
WORKDIR /app

# Package managers aren't needed at runtime and are a common source of CVEs.
# The data directory is created owned by the app user so an anonymous
# volume (when nothing is mounted) is writable.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && mkdir /data && chown 1000:1000 /data

# Files stay owned by root, so the app user can't modify its own code.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Numeric UID/GID (the image's "node" user) so runAsNonRoot checks can verify it.
USER 1000:1000
VOLUME /data
EXPOSE 3000

# Liveness only (does not contact put.io). busybox wget ships with alpine.
# Shell form, so it follows PORT if that is changed at runtime.
# During start-up it checks every 2s so the container reports healthy quickly.
HEALTHCHECK --interval=60s --timeout=10s --start-period=15s --start-interval=2s \
    CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3000}/healthcheck" || exit 1

# Node runs as PID 1 and handles SIGTERM/SIGINT itself (graceful shutdown in
# src/server.ts); it spawns no child processes, so no init process is needed.
CMD ["node", "src/server.ts"]
