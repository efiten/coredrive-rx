# syntax=docker/dockerfile:1
# CoreDrive RX as a container: the static site served by Caddy, with config.json
# written at startup from RX_* environment variables (docker/entrypoint.sh).
#
#   docker build -t coredrive-rx .
#   docker run -p 8080:8080 -e RX_MQTT_URL=wss://mqtt.example.com coredrive-rx

# The build output is plain static files, the same on every platform, so it is built
# once on the builder's own platform even when the image targets several.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.js ./
COPY public ./public
COPY src ./src
# A local config.json must never ship: it would hold a deployment's broker login.
RUN npm run build && rm -f dist/config.json dist/config.example.json

FROM caddy:2-alpine
RUN apk add --no-cache jq \
 && addgroup -S -g 10001 rx \
 && adduser -S -D -H -u 10001 -G rx rx \
 && mkdir -p /etc/coredrive-rx \
 && chown rx:rx /etc/coredrive-rx /config /data
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY docker/config-from-env.jq /usr/local/share/coredrive-rx/config-from-env.jq
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/coredrive-rx-entrypoint
COPY --from=build /app/dist /srv

ENV RX_PORT=8080 \
    RX_CONFIG_DIR=/etc/coredrive-rx
USER rx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${RX_PORT}/" || exit 1
ENTRYPOINT ["coredrive-rx-entrypoint"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
