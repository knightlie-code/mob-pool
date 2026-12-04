# GPU worker image: builds the RCKangaroo fork and runs gpu/pool-bridge.js. Published as
# ghcr.io/knightlie-code/mob-pool-gpu (see compose.yaml and .github/workflows/images.yml).
# To build it yourself, from the repository root:
#   docker build -f gpu/Dockerfile -t mobpool-gpu .
# Self-test (needs the NVIDIA Container Toolkit), then join:
#   docker run --rm --gpus all mobpool-gpu selftest
#   docker run -d --gpus all --stop-timeout 120 -v kpool:/data -e SERVER=https://pool.example \
#     -e ADDRESS=bc1q... -e MODE=hopper mobpool-gpu
# MODE is joey, hopper or bigred (INTENSITY overrides it). `docker stop` hands the herd back.
# The herd checkpoint lives in /data, so keep that volume between runs.

FROM nvidia/cuda:12.8.0-devel-ubuntu22.04 AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ make && rm -rf /var/lib/apt/lists/*
COPY gpu/rckangaroo /src/rckangaroo
RUN cmake -S /src/rckangaroo -B /src/build -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /src/build -j"$(nproc)"

FROM nvidia/cuda:12.8.0-base-ubuntu22.04
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY worker ./worker
COPY coordinator ./coordinator
COPY gpu/pool-bridge.js gpu/seed.js gpu/selftest.js gpu/verify-walk.js ./gpu/
COPY --from=build /src/build/bin/ /app/gpu/bin/
ENV RCK_BIN=/app/gpu/bin/rckangaroo SERVER="" ADDRESS="" GPUS="" MODE="hopper" INTENSITY="" \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility
VOLUME /data
ENTRYPOINT ["sh","-c","if [ \"$1\" = selftest ]; then shift; exec node gpu/selftest.js --bin \"$RCK_BIN\" \"$@\"; fi; exec node gpu/pool-bridge.js --server \"$SERVER\" --address \"$ADDRESS\" --data /data ${GPUS:+--gpus \"$GPUS\"} \"$@\"","--"]
