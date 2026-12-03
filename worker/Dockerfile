# CPU worker image: joins a pool with one `docker run`. Build from the repo root:
#   docker build -f worker/Dockerfile -t kangaroo-cpu .
# The native GPU worker (RCKangaroo fork) has its own image, gpu/Dockerfile.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY worker ./worker
# SERVER, ADDRESS, INTENSITY, LABEL are passed as -e env vars at run time.
ENV SERVER="" ADDRESS="demo-no-payout" INTENSITY="0.5" LABEL="docker-worker"
VOLUME /data
ENTRYPOINT ["sh","-c","node worker/cli.js --server \"$SERVER\" --address \"$ADDRESS\" --intensity \"$INTENSITY\" --label \"$LABEL\" --data /data"]
