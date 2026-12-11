# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Stage 1: Image optimization (sharp) and static site build (Astro)
# Native build via $BUILDPLATFORM to avoid slow QEMU emulation in sharp
# -----------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:22-slim AS builder

ARG GALLERY_TITLE="Wedding Gallery"
ARG GALLERY_DATE=""
ENV GALLERY_TITLE=$GALLERY_TITLE
ENV GALLERY_DATE=$GALLERY_DATE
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
