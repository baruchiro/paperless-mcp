# Builder stage
FROM node:24-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

RUN npm prune --omit=dev

# Production stage
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS production

WORKDIR /app
COPY --from=builder /app/build ./build
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json

EXPOSE 3000
ENTRYPOINT [ "/nodejs/bin/node", "build/index.js", "--http", "--port", "3000" ]
