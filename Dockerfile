# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Stage 1: Image optimization (sharp) and static site build (Astro)
# Native build via $BUILDPLATFORM to avoid slow QEMU emulation in sharp
# -----------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:22-slim AS builder

ARG GALLERY_TITLE="Wedding Gallery"
ARG GALLERY_DATE=""
ARG ENABLE_FACE_CLUSTERING="true"
ARG FACE_MODEL_PACK="buffalo_l"
ARG FACE_CLUSTER_THRESHOLD="0.45"
ARG FACE_MIN_PHOTOS="2"
ENV GALLERY_TITLE=$GALLERY_TITLE
ENV GALLERY_DATE=$GALLERY_DATE
ENV FACE_MODEL_PACK=$FACE_MODEL_PACK
ENV FACE_CLUSTER_THRESHOLD=$FACE_CLUSTER_THRESHOLD
ENV FACE_MIN_PHOTOS=$FACE_MIN_PHOTOS
ENV ASTRO_TELEMETRY_DISABLED=1
WORKDIR /app

# Enable pnpm via Corepack
RUN corepack enable

# Install dependencies with frozen lockfile and pnpm security settings
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Copy source code, scripts, and raw photo folders
COPY astro.config.mjs tsconfig.json ./
COPY public ./public
COPY scripts ./scripts
COPY src ./src
COPY assets ./assets

# Generate WebP grid thumbnails, high-res JPGs, and gallery manifest
RUN pnpm run prepare:photos

# Optionally detect & cluster faces at build time (cached across Docker builds)
RUN --mount=type=cache,target=/app/.cache \
    if [ "$ENABLE_FACE_CLUSTERING" = "true" ]; then pnpm run prepare:faces; fi

# Build static production output in dist/
RUN pnpm run build

# -----------------------------------------------------------------------------
# Stage 2: Lightweight Nginx static server
# -----------------------------------------------------------------------------
FROM nginx:1.27-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:80/ > /dev/null || exit 1
