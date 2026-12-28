# Runs a website the way Cloudflare does, with a local signup database.
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /site
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN chown -R node:node /site
USER node
ENV WRANGLER_SEND_METRICS=false CI=true
CMD ["sh", "-c", "npx wrangler d1 execute rtgt-launch-signups --local --file schema.sql && exec npx wrangler dev --local --ip 0.0.0.0 --port 8080"]
