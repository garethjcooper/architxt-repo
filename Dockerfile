FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV ARCHITXT_REPO_PORT=5002
EXPOSE 5002

CMD ["node", "src/index.js"]
