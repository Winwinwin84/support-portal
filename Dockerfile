FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm install --omit=dev

COPY src ./src

ENV NODE_ENV=production \
    DATA_DIR=/data \
    ATTACHMENTS_DIR=/attachments

VOLUME ["/data", "/attachments"]
EXPOSE 3000

CMD ["node", "src/server.js"]
