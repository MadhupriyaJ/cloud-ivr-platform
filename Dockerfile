# Hospital AI IVR — backend + admin app in one image.
# Build:  docker build -t cloud-ivr .
# Run:    docker run --env-file backend-nestjs/.env -p 8010:8010 cloud-ivr
#
# Matches the existing deployment model (one Node process serves the API, the
# websockets and the built React app). Secrets come from the environment at
# run time; none are baked into the image.

FROM node:20-bookworm-slim AS frontend
WORKDIR /app/typescript/vite
COPY typescript/vite/package*.json ./
# The frontend package.json references the backend folder; give it one.
COPY backend-nestjs/package.json /app/backend-nestjs/package.json
RUN npm ci --no-audit --no-fund
COPY typescript/vite/ ./
RUN npx vite build

FROM node:20-bookworm-slim AS backend
WORKDIR /app/backend-nestjs
COPY backend-nestjs/package*.json ./
RUN npm ci --no-audit --no-fund
COPY backend-nestjs/ ./
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
ENV NODE_ENV=production \
    PORT=8010 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=backend /app/backend-nestjs/node_modules ./node_modules
COPY --from=backend /app/backend-nestjs/dist ./dist
COPY --from=backend /app/backend-nestjs/package.json ./package.json
COPY --from=backend /app/backend-nestjs/scripts ./scripts
COPY --from=frontend /app/typescript/vite/dist ./public
COPY database ./database
USER node
EXPOSE 8010
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8010)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
