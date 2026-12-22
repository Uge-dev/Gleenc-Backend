FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    clamav clamav-daemon clamav-freshclam ca-certificates tini util-linux \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY client ./client
COPY deploy/render-test/start-render.sh ./deploy/start-render.sh
ENV NODE_ENV=production \
    PORT=10000 \
    CLAMAV_HOST=127.0.0.1 \
    CLAMAV_PORT=3310 \
    CLAMAV_DATABASE_PATH=/var/data/clamav \
    SHARED_PRIVATE_STORAGE_PATH=/var/data/private-assets \
    UPLOADS_PATH=/var/data/uploads
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["bash", "/app/deploy/start-render.sh"]
