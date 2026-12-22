# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY prompts ./prompts

USER node

# Default to continuous monitor loop; override with ["node", "dist/cli.js", "monitor", "--once"] for ACA Scheduled Jobs.
CMD ["node", "dist/cli.js", "monitor"]
