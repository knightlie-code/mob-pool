# Pool server image: the site, the API and the bank of walks in one Node process.
# The worker images are worker/Dockerfile (CPU) and gpu/Dockerfile.
#
# Everything the pool must not lose (the blinding secret, every point, the ledger,
# the bank) lives in DATA_DIR, so give it a persistent disk:
#   docker run -v pooldata:/data -e DATA_DIR=/data -p 8140:8140 IMAGE
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY coordinator ./coordinator
COPY web ./web
ENV PUZZLE=140
EXPOSE 8140
CMD ["node", "coordinator/server.js"]
