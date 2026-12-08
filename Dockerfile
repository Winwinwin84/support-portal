FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends tzdata \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production \
    TZ=Asia/Kuala_Lumpur \
    ATTACHMENTS_DIR=/attachments

VOLUME ["/attachments"]
EXPOSE 3000

CMD ["node", "src/server.js"]
