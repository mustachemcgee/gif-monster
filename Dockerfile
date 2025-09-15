# Dockerfile
FROM node:20-slim

# Install ffmpeg for conversions
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy only package manifests first for better layer caching
COPY package*.json ./

# Use npm install (works without package-lock.json)
RUN npm install --omit=dev

# Now copy the rest of your app
COPY . .

ENV NODE_ENV=production
CMD ["node", "index.js"]
