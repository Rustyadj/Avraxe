# Simulated Linux desktop for connector acceptance: a real X server (Xvfb) with the
# tools the connector drives. This is a virtual display, not a physical device.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xdotool imagemagick xclip xterm x11-utils chromium fonts-dejavu-core procps \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 entry.sh /entry.sh
ENTRYPOINT ["/entry.sh"]
