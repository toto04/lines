# Builds the page, then runs the server with Bun. One process, one SQLite file in /data.
FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.4.5-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 LINES_DB=/data/lines.sqlite
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && mkdir /data && chown bun:bun /data
COPY src/shared src/shared
COPY src/server src/server
# The one file of the dispatcher that the server uses, too.
COPY src/dispatcher/outcome.ts src/dispatcher/outcome.ts
# Fails here, not in production, when the server imports something that isn't copied above.
RUN bun build src/server/index.ts --target=bun --outdir=/tmp/imports > /dev/null && rm -r /tmp/imports
COPY --from=build /app/dist dist
USER bun
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["bun", "src/server/index.ts"]
