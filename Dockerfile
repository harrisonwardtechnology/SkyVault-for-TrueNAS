# Skyvault for TrueNAS: one container. Build it with:
#   docker build -t skyvault:2026.12.24 .
ARG RCLONE_VERSION=1.76.0
FROM rclone/rclone:${RCLONE_VERSION} AS rclone

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:22-alpine
ARG VERSION=dev
LABEL org.opencontainers.image.title="Skyvault for TrueNAS" org.opencontainers.image.source="https://github.com/harrisonwardtechnology/skyvault-for-truenas" org.opencontainers.image.vendor="Harrison Ward Technology" org.opencontainers.image.version="$VERSION"
RUN apk add --no-cache openssl ca-certificates tzdata tini
WORKDIR /app
ENV NODE_ENV=production
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./package.json
COPY src ./src
COPY public ./public
COPY skyvault.sh /usr/local/bin/skyvault
RUN chmod 755 /usr/local/bin/skyvault
# 568 is the TrueNAS apps user.
USER 568:568
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
ENTRYPOINT ["/sbin/tini", "--", "skyvault"]
