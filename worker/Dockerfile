# CPU worker image: joins a pool with one `docker run`. Build from the repo root:
#   docker build -f worker/Dockerfile -t kangaroo-cpu .
#   docker run -d --name kangaroo-cpu --restart unless-stopped --stop-timeout 60 -v kangaroo-cpu:/data \
#     -e SERVER=https://pool.example -e ADDRESS=bc1q... -e MODE=hopper kangaroo-cpu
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
