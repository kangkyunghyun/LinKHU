# Docker Official Image node:22.24.0-bookworm-slim, linux/arm64 manifest
FROM docker.io/library/node@sha256:7711aab0bb9feb387d3485569ee37afd3be7f3570d4d861566dded8a5a75b574 AS source
RUN test "$(node -p 'process.version + process.arch')" = v22.24.0arm64 && \
    mkdir -p /rootfs/lib/aarch64-linux-gnu /rootfs/bin && \
    cp /usr/local/bin/node /usr/bin/flock /rootfs/bin/ && \
    cp -L /lib/ld-linux-aarch64.so.1 /rootfs/lib/ && \
    cd /lib/aarch64-linux-gnu && cp -L libdl.so.2 libstdc++.so.6 libm.so.6 libgcc_s.so.1 libpthread.so.0 libc.so.6 /rootfs/lib/aarch64-linux-gnu/

FROM scratch
COPY --from=source /rootfs/ /
WORKDIR /app
COPY server/runtime.mjs server/service.mjs server/direct.mjs server/store.mjs server/rights.mjs server/audit.mjs ./server/
COPY workers/promotions.sql workers/promotions.mjs ./workers/
COPY landing/theme.js landing/landing.css ./landing/
COPY landing/assets/linkhu-icon.png ./landing/assets/
COPY landing/promote/review.js landing/promote/review.css landing/promote/promote.css ./landing/promote/
COPY landing/promote/admin/admin.js landing/promote/admin/index.html ./landing/promote/admin/
COPY landing/promote/rights/policy.mjs ./landing/promote/rights/
USER 10001:10001
ENTRYPOINT ["/bin/flock","-nF","/state","/bin/node","/app/server/runtime.mjs"]
