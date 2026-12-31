# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# =============================================================================
# wavekit-sdr-host Dockerfile
# Multi-stage build for RTL-SDR dongle hosting with rtlmux fanout
# Platforms: linux/amd64, linux/arm64
# =============================================================================

ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# Stage: rtlmux-build
FROM ${DEBIAN_IMAGE} AS rtlmux-build

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential git ca-certificates libevent-dev gengetopt \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Pinned slepp/rtlmux (GitLab, canonical source) plus WaveKit's reconnect fix:
# upstream writes client commands to a freed rtl_tcp connection during the
# reconnect gap. Regression harness: scripts/native-patches/run-rtlmux-tests.sh
ARG RTLMUX_REF=60bc8de9cc4085603463801d6d1fe20da7c28484

COPY scripts/native-patches/rtlmux-server-reconnect.patch /build/rtlmux-server-reconnect.patch

RUN git clone https://gitlab.com/slepp/rtlmux.git && \
    cd rtlmux && \
    git checkout --detach "${RTLMUX_REF}" && \
    git apply --check /build/rtlmux-server-reconnect.patch && \
    git apply /build/rtlmux-server-reconnect.patch && \
    make -j$(nproc) && \
    cp rtlmux /usr/local/bin/

# Stage: rtlsdr-build
FROM ${DEBIAN_IMAGE} AS rtlsdr-build

# osmocom/rtl-sdr v2.0.2
ARG RTLSDR_REF=619ac3186ea0ffc092615e1f59f7397e5e6f668c

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake git pkg-config libusb-1.0-0-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

RUN git clone --no-checkout https://github.com/osmocom/rtl-sdr.git && \
    cd rtl-sdr && \
    git checkout --detach "${RTLSDR_REF}" && \
    mkdir build && cd build && \
    cmake -DCMAKE_BUILD_TYPE=Release \
      -DDETACH_KERNEL_DRIVER=ON \
      -DINSTALL_UDEV_RULES=OFF \
      -DBUILD_TESTING=OFF \
      .. && \
    make -j$(nproc) && \
    make install

# TypeScript and production dependencies are JavaScript-only. Build them on the
# build machine rather than emulating Node for ARM64 cross-builds.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS node-build

# Install pnpm v10
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

WORKDIR /app

# Copy workspace configuration
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json .npmrc ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/api-types/package.json packages/api-types/tsconfig.json ./packages/api-types/
COPY packages/sdr-host/package.json packages/sdr-host/tsconfig.json packages/sdr-host/tsconfig.build.json ./packages/sdr-host/
COPY packages/shared/src ./packages/shared/src
COPY packages/api-types/src ./packages/api-types/src
COPY packages/sdr-host/src ./packages/sdr-host/src

# Install dependencies and build
# Keep the virtual store inside /app so dependency links survive the runtime copy.
RUN pnpm install --frozen-lockfile --prod=false --config.enable-global-virtual-store=false && \
    pnpm --filter @wavekit/shared build && \
    pnpm --filter @wavekit/api-types build && \
    pnpm --filter @wavekit/sdr-host build && \
    CI=true pnpm prune --prod --config.enable-global-virtual-store=false

# Supply the target architecture's Node binary, not the build machine's binary.
FROM ${NODE_IMAGE} AS node-runtime

# Stage: runtime
FROM ${DEBIAN_IMAGE} AS runtime

LABEL maintainer="WaveKit Contributors"
LABEL description="RTL-SDR dongle host with rtlmux fanout and status API"
LABEL version="1.0.0"

# Runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    libevent-2.1-7 \
    libevent-pthreads-2.1-7 \
    libusb-1.0-0 \
    usbutils \
    curl \
    ca-certificates \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

# The shared installer checks the publisher's hashes for the target platform.
ARG TARGETARCH
RUN --mount=type=bind,source=docker/scripts/install-s6.sh,target=/tmp/install-s6.sh \
    sh /tmp/install-s6.sh "${TARGETARCH}"

# Prepare s6-overlay directories
RUN mkdir -p /run/service && chmod 755 /run/service
# sdr-host state (unit id); docker-compose.yml mounts a host directory here. With
# VOLUME /state a run without a mount gets an anonymous volume: compose keeps it across
# `up` recreates, but `docker compose down` + `up`, `docker rm` + `run`, `down -v` and
# `run --rm` all start a new empty one (and a new id), so a named volume or host
# directory is required for a stable id. sdr-host detects an anonymous volume
# (mountinfo) and a tmpfs here and reports no unit id for either.
RUN mkdir -p /state
VOLUME /state

# Copy binaries
COPY --from=rtlmux-build /usr/local/bin/rtlmux /usr/local/bin/
COPY --from=rtlsdr-build /usr/local/bin/rtl_* /usr/local/bin/
COPY --from=rtlsdr-build /usr/local/lib/librtlsdr* /usr/local/lib/
RUN echo "/usr/local/lib" > /etc/ld.so.conf.d/rtl-sdr.conf && ldconfig

# Copy Node.js runtime and application
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/
COPY --from=node-build /app/package.json /app/package.json
COPY --from=node-build /app/packages/sdr-host/dist /app/dist
# Operator page: static, read-only assets served by the API.
COPY packages/sdr-host/ui /app/ui
COPY --from=node-build /app/node_modules /app/node_modules
COPY --from=node-build /app/packages/shared/package.json /app/packages/shared/package.json
COPY --from=node-build /app/packages/shared/dist /app/packages/shared/dist
COPY --from=node-build /app/packages/api-types/package.json /app/packages/api-types/package.json
COPY --from=node-build /app/packages/api-types/dist /app/packages/api-types/dist

# Copy s6-overlay service definitions
COPY packages/sdr-host/docker/overlay/s6-overlay/s6-rc.d /etc/s6-overlay/s6-rc.d
RUN chmod -R 755 /etc/s6-overlay/s6-rc.d

WORKDIR /app

# Environment defaults
ENV SDR_HOST_LOGGING__LEVEL=info \
    SDR_HOST_RTLMUX__PORT=5555 \
    SDR_HOST_API__PORT=8080

# Expose ports
# 5555: rtlmux IQ stream
# 5556: rtlmux stats HTTP
# 8080: Status API
EXPOSE 5555 5556 8080

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD curl -f http://localhost:8080/health || exit 1

ENTRYPOINT ["/init"]
