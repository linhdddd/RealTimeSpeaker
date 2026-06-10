# Build context = repository root (see docker-compose.yml)
FROM node:22-bookworm-slim

# mediasoup builds/downloads its native worker at install time.
# python3 + build tools are the fallback when no prebuilt binary matches the platform.
RUN apt-get update && apt-get install -y --no-install-recommends \
        python3 python3-pip build-essential ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Allow pip-installed meson/ninja during a worker build on Debian "externally managed" python
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV NODE_ENV=production

WORKDIR /app

# Install deps first for better layer caching
COPY server/package.json ./
RUN npm install --omit=dev

# App source
COPY server/ ./
COPY apps/ ./apps/

EXPOSE 3000
CMD ["node", "src/index.js"]
