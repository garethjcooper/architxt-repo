FROM node:24-slim

# git is required at runtime: POST /v1/analyze clones remote repo URIs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV ARCHITXT_REPO_PORT=5002
EXPOSE 5002

CMD ["node", "src/index.js"]
