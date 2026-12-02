FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production \
    DATA_DIR=/data \
    ATTACHMENTS_DIR=/attachments

VOLUME ["/data", "/attachments"]
EXPOSE 3000

CMD ["node", "src/server.js"]
