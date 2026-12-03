FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src/ ./src/
RUN mkdir -p /input /app/.auth /data /downloads /output

ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
ENTRYPOINT ["node", "/app/src/mapper.mjs", "--input-dir", "/input", "--auth", "/app/.auth/fundpilot.json", "--data", "/data", "--downloads", "/downloads", "--out", "/output"]
