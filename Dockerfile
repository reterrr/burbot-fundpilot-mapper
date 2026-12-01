# Playwright 1.65.1 matches the version pinned in package-lock.json.
# Includes Chromium and required OS packages.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV NODE_ENV=production \
    HEADLESS=1

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src/ ./src/

# Keep the automation session outside the image and away from source control.
RUN mkdir -p /app/.auth && chown -R pwuser:pwuser /app
USER pwuser

CMD ["npm", "run", "discover"]
