# Wedding Gallery

An editorial wedding photo gallery built with **Astro 7.5**. Designed with a minimalist museum-catalog aesthetic, continuous multi-chapter browsing, adaptive desktop/mobile navigation, and a full-screen white lightbox.

## Preview

![Editorial split hero](docs/screenshots/hero-desktop.webp)

## Features

- **Full-bleed 50/50 editorial hero (`100svh`):** prominent event date, monumental `Cormorant Garamond` display title, and edge-to-edge cover photograph.
- **Dynamic chapter discovery & continuous scroll:** automatically discovers any photo subfolders inside `assets/photos/` and renders all chapters continuously with `IntersectionObserver` progressive batch loading to handle 1,000+ photos smoothly.
- **Adaptive navigation:**
  - **Desktop:** two-state sticky header using GPU `transform` (zero layout reflow) that folds to a single chapter row while scrolling down and reveals the full header when scrolling up.
  - **Mobile:** floating `Ir a` pill while scrolling down paired with a native `<dialog>` bottom sheet listing every chapter, photo counts, and current scroll position.
- **White museum lightbox (`<dialog>`):** keyboard navigation (`←`, `→`, `Esc`), touch swipe, adjacent image preloading, filename copy, URL deep-linking, and high-resolution (`2048px`) individual downloads.
- **Incremental image pipeline (`sharp`):** generates cached `900px` WebP grid thumbnails and `2048px` progressive JPG full-res images while preserving EXIF orientation and chronological order.
- **Environment-based configuration (`.env`):** customize the gallery title and date without editing source code, with safe fallbacks (`Wedding Gallery` and the current execution date) and a clean empty state when no photos are present.

## Requirements

- **Node.js** `>= 22.23.4`
- **pnpm** `10+`
- _(Optional for deployment)_ **Docker** / **Docker Compose**

## Project Structure

```text
.
├── .env.example             # Environment variable template
├── assets/
│   └── photos/              # Raw photo folders (git-ignored, auto-discovered)
│       ├── 01-Getting Ready/
│       ├── 02-Ceremony/
│       ├── 03-Portraits/
│       └── 04-Party/
├── public/
│   └── photos/              # Generated WebP grid + JPG full-res derivatives (git-ignored)
├── scripts/
│   └── prepare-photos.mjs   # Incremental sharp pipeline + JSON manifest generator
├── src/
│   ├── components/          # Hero, StickyNav, SceneGallery, Lightbox
│   ├── data/                # Auto-generated gallery.json (git-ignored)
│   ├── layouts/             # Base HTML layout and font loading
│   ├── lib/                 # .env config helper and safe gallery loader
│   ├── pages/               # Main entry page (index.astro)
│   ├── scripts/             # Client scrollspy, batching, lightbox, and mobile sheet
│   ├── styles/              # OKLCH tokens.css, base.css, gallery.css
│   └── types/               # TypeScript manifest types
├── Dockerfile               # Multi-stage build (Node 22 + Nginx Alpine)
├── docker-compose.yml       # Ready to use
└── nginx.conf               # Static config with gzip and immutable caching
```

### How chapter folders are discovered and ordered

Place any number of subfolders inside `assets/photos/`. `scripts/prepare-photos.mjs` automatically discovers every folder containing `.jpg`, `.jpeg`, `.png`, or `.webp` images and orders them by:

1. **Numeric folder prefix** if present (e.g., `01-Ceremony`, `02-Cocktail`, `03-Party` — the numeric prefix is stripped from the displayed title).
2. **Lowest photo number** inside each folder (for chronologically numbered wedding exports such as `Photo (1).jpg`, `Photo (104).jpg`, etc.).
3. **Alphabetical order** as a fallback.

## Configuration (`.env`)

Copy `.env.example` to `.env` and set your event details:

```bash
cp .env.example .env
```

```dotenv
# Gallery display title (fallback: Wedding Gallery)
GALLERY_TITLE="Wedding Gallery"

# Event date in YYYY-MM-DD format (empty = current execution date)
GALLERY_DATE=""
```

- If `.env` is missing or values are left empty, the site defaults to **`Wedding Gallery`** and the **current execution date**.
- If no photos have been prepared yet, the page renders a clean empty state instead of broken images or build errors.

## Local Development

1. Install dependencies:

```bash
pnpm install
```

2. Create `.env` from `.env.example` and place your photo subfolders inside `assets/photos/`.

3. Generate optimized thumbnails and `src/data/gallery.json` (incremental — subsequent runs skip unchanged images):

```bash
pnpm run prepare:photos
```

4. Start the development server:

```bash
pnpm run dev
```

Open `http://localhost:4321` in your browser.

### Available Commands

| Command                   | Description                                                             |
| :------------------------ | :---------------------------------------------------------------------- |
| `pnpm run prepare:photos` | Optimizes images in `assets/photos/` and writes `src/data/gallery.json` |
| `pnpm run dev`            | Starts the Astro development server                                     |
| `pnpm run build`          | Builds the static production site into `dist/`                          |
| `pnpm run preview`        | Previews the production build locally                                   |

### Customizing Hero or Chapter Banner Covers

Edit `COVER_OVERRIDES` in `scripts/prepare-photos.mjs` with the target photo number and re-run `pnpm run prepare:photos` (takes <1 second when thumbnails are cached):

```js
const COVER_OVERRIDES = {
  hero: 472,
  scenes: {
    ceremony: 245,
  },
}
```

## Docker Deployment

Raw photos and `.env` are excluded from Git. To build and run the gallery in a container:

### Option A — Build with Docker Compose (reads `.env` automatically)

```bash
docker compose build
docker compose up -d
```

The gallery will be served at `http://localhost:8080`.

### Option B — Build and run with Docker

```bash
docker build \
  --build-arg GALLERY_TITLE="Your Title" \
  --build-arg GALLERY_DATE="2026-10-03" \
  -t wedding-gallery:latest .

docker run -d --name wedding-gallery -p 8080:80 --restart unless-stopped wedding-gallery:latest
```

> The runtime stage uses `nginx:1.27-alpine`, serving static assets with `gzip` compression and 1-year immutable caching for `/photos/` and `/_astro/` with a minimal memory footprint (~15 MB RAM).
