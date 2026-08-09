# node:sqlite (DatabaseSync, used by src/store.js) does not exist before 22.5 and
# is only stable from 24, so this cannot be pinned lower.
FROM node:24-alpine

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
