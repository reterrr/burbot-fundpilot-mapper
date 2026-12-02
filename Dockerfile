FROM node:24-bookworm-slim

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src/ ./src/

RUN chmod -R a+rX /app && chown node:node /app
USER node

CMD ["npm", "run", "migration:plan"]
