FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

COPY package.json package-lock.json ./
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && npm ci --omit=dev --no-audit --no-fund \
    && npx --no-install playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    && chmod -R a+rX /ms-playwright

COPY --chmod=u=rwX,go=rX src/ ./src/

ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
ENTRYPOINT ["node", "/app/src/mapper.mjs", "--input-dir", "/input", "--auth", "/app/.auth/fundpilot.json", "--data", "/data", "--downloads", "/downloads", "--out", "/output"]
