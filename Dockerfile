FROM node:24.14.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web web
COPY tsconfig.json ./
COPY src src
COPY scripts scripts
RUN npm run build && ./node_modules/.bin/tsc --noEmit false --outDir dist && npm prune --omit=dev --no-audit --no-fund

FROM node:24.14.0-bookworm-slim AS api
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist/src src
COPY --from=build /app/dist/scripts scripts
COPY scripts/check-container.mjs scripts/
COPY --from=build /app/web/dist web/dist
COPY package.json ./
COPY db db
RUN mkdir /state && chown node:node /state
USER node
CMD ["node","src/server.js"]

FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim AS worker
WORKDIR /app
COPY requirements-documents.txt ./
RUN uv pip install --system --no-cache -r requirements-documents.txt
COPY --from=api /usr/local/bin/node /usr/local/bin/node
COPY --from=api /app/node_modules node_modules
COPY --from=api /app/src src
COPY package.json ./
COPY scripts/render-document.py scripts/
ENV DOCUMENT_PYTHON=/usr/local/bin/python3
USER 1000:1000
CMD ["node","src/worker.js"]
