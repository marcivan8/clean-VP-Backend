# --- Stage 1: Build the React Frontend ---
FROM node:22-slim AS frontend-build
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
# client/src/index.css and client/src/designSystem.js import from
# "../../Vibed Design System/", i.e. /app/Vibed Design System here. Without
# this copy the build fails: ENOENT '../../Vibed Design System/styles.css'.
COPY ["Vibed Design System/", "/app/Vibed Design System/"]
# client/src imports ../../../shared/*.cjs (modules also used by the backend),
# which resolves to /app/shared here.
COPY shared/ /app/shared/

ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL
ENV VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY
# Optional: the client has a fallback project key (see client/src/lib/analytics.js)
ARG VITE_POSTHOG_KEY
ARG VITE_POSTHOG_HOST
ENV VITE_POSTHOG_KEY=$VITE_POSTHOG_KEY
ENV VITE_POSTHOG_HOST=$VITE_POSTHOG_HOST

RUN npm run build

# --- Stage 2: Setup the Backend ---
FROM node:22-slim
WORKDIR /usr/src/app

# Install system dependencies needed for canvas/sharp/tensorflow
# ffmpeg is installed here (not just ffmpeg-static) because the static npm build
# omits libfreetype, which is required by the drawtext filter used for caption export.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    python3 \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    curl \
    ffmpeg \
    zip \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --only=production

COPY . .
COPY --from=frontend-build /app/client/dist ./client/dist

# Caption fonts are now committed as real .ttf files in client/public/fonts/
# (arrived via `COPY . .` above) instead of being fetched at build time.
#
# HISTORY / WHY: this used to curl each font from jsDelivr's @fontsource npm
# package path (`/npm/@fontsource/{slug}@4/files/{slug}-{subset}-{weight}-
# normal.ttf`) at build time. That URL was fundamentally broken — @fontsource
# v4 packages only ever shipped .woff/.woff2, never .ttf — so EVERY one of
# these curl calls 404'd, on every build, in every environment, silently
# (`|| echo "... (skipped)"` let the build continue). Captions were never
# actually using a pre-baked font; they were always falling through to
# jobs/exportProcessor.js's runtime Google Fonts legacy-API fallback or, if
# that also failed, a plain system font — which is why captions kept
# rendering in the wrong font no matter what was fixed in the app code.
#
# FIX: fonts are now sourced from the npm registry (reliable, unlike a
# specific CDN — @fontsource/{slug}@4, which DOES ship real files there) and
# converted from .woff2 to .ttf with fonttools, then committed directly into
# client/public/fonts/. Zero network dependency at build time or export time.
#
# ---- font gate ---------------------------------------------------------
# Fonts are committed under client/public/fonts/. Nothing is downloaded
# at build time. This check fails the build if any FONT_SPECS entry is
# missing, truncated, or is an invalid font binary.
RUN node scripts/verify-fonts.js

# Make the vendored fonts visible to fontconfig too, so anything that resolves
# by family name rather than absolute path finds them.
RUN mkdir -p /usr/share/fonts/truetype \
 && ln -sf /usr/src/app/client/public/fonts /usr/share/fonts/truetype/vibed \
 && fc-cache -f \
 && fc-list | grep -c . | xargs -I{} echo "[fonts] fontconfig sees {} faces"

RUN chown -R node:node /usr/src/app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD curl -f http://localhost:${PORT:-3000}/health || exit 1

CMD [ "node", "index.js" ]
