# TinyFlow backend image, shared by the api, worker, and setup services in
# docker-compose.yml (they differ only by command). Runs TypeScript directly
# via tsx; a compiled production image is planned once the build pipeline
# emits JS.
FROM node:22-alpine

RUN corepack enable
WORKDIR /app

# Install dependencies first so source edits don't bust this layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/auth/package.json packages/auth/
COPY packages/credentials/package.json packages/credentials/
COPY packages/database/package.json packages/database/
COPY packages/engine/package.json packages/engine/
COPY packages/expressions/package.json packages/expressions/
COPY packages/nodes/package.json packages/nodes/
COPY packages/schemas/package.json packages/schemas/
RUN pnpm install --frozen-lockfile

COPY . .

CMD ["pnpm", "--filter", "@tinyflow/api", "dev"]
