# CPU worker image, published as ghcr.io/knightlie-code/mob-pool-cpu (see compose.yaml and
# .github/workflows/images.yml). Joins a pool with one `docker run`. To build it yourself, from the repo root:
#   docker build -f worker/Dockerfile -t mobpool-cpu .
#   docker run -d --name mobpool-cpu --restart unless-stopped --stop-timeout 60 -v mobpool-cpu:/data \
#     -e SERVER=https://pool.example -e ADDRESS=bc1q... -e MODE=hopper mobpool-cpu
# MODE is joey, hopper or bigred; CORES and INTENSITY override it. `docker stop` hands the walks back.
# The native GPU worker (RCKangaroo fork) has its own image, gpu/Dockerfile.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY worker ./worker
ENV SERVER="" ADDRESS="" MODE="hopper" CORES="" INTENSITY=""
VOLUME /data
# exec, so `docker stop` reaches node and the walks go back to the pool instead of being cut off
ENTRYPOINT ["sh","-c","exec node worker/cli.js --data /data \"$@\"","--"]
