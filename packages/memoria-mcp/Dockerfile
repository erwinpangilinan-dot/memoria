# node:sqlite (DatabaseSync in src/store.js) does not exist before 22.5, so this
# cannot be pinned lower. Debian rather than Alpine because sqlite-vec ships
# glibc-only prebuilt binaries and @xenova/transformers pulls in onnxruntime-node,
# and neither loads against musl.
FROM node:22-slim

WORKDIR /app

# Copy package metadata and install dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy source files
COPY src ./src

# Create default vault directories
RUN mkdir -p /app/vault/.memoria

ENV NODE_ENV=production
ENV MEMORIA_VAULT_PATH=/app/vault
ENV MEMORIA_DB_PATH=/app/vault/.memoria/index.db
ENV MEMORIA_HTTP_HOST=0.0.0.0
ENV MEMORIA_HTTP_PORT=8765

EXPOSE 8765

CMD ["node", "src/http.js"]
