import type { PhotoItem, SceneMeta } from '../types/gallery';

interface ClientPayload {
	scenes: SceneMeta[];
	photos: PhotoItem[];
}

const BATCH_SIZE = 30;
const MASONRY_BREAKPOINT = '(max-width: 1024px)';
const DEFAULT_GAP_RATIO = 0.032;

interface SceneMasonryState {
	grid: HTMLElement;
	cols: HTMLElement[];
	heights: number[];
	colCount: number;
	renderedCount: number;
}

function createTileElement(photo: PhotoItem, index: number, sceneTitle: string): HTMLButtonElement {
	const btn = document.createElement('button');
	const ratio = photo.width > 0 ? photo.height / photo.width : 1;
	btn.type = 'button';
	btn.className = 'photo-tile';
	btn.dataset.photoId = photo.id;
	btn.dataset.photoIndex = String(index);
	btn.dataset.photoRatio = ratio.toFixed(6);
	btn.style.aspectRatio = `${photo.width} / ${photo.height}`;
	btn.setAttribute('aria-label', `Abrir fotografía ${photo.filename}`);

	const img = document.createElement('img');
	img.className = 'photo-tile__img';
	img.src = photo.gridSrc;
	img.alt = `${sceneTitle}, fotografía ${index + 1}`;
	img.width = photo.width;
	img.height = photo.height;
	img.loading = 'lazy';
	img.decoding = 'async';

	const veil = document.createElement('span');
	veil.className = 'photo-tile__veil';
	veil.setAttribute('aria-hidden', 'true');

	btn.append(img, veil);
	return btn;
}

function getColumnCount(mq: MediaQueryList): number {
	return mq.matches ? 2 : 3;
}

function getGapRatio(grid: HTMLElement, colCount: number): number {
	const width = grid.clientWidth;
	if (!width || colCount <= 0) return DEFAULT_GAP_RATIO;
	const gapPx = Number.parseFloat(getComputedStyle(grid).columnGap) || 14;
	const colWidth = (width - gapPx * (colCount - 1)) / colCount;
	return colWidth > 0 ? gapPx / colWidth : DEFAULT_GAP_RATIO;
}

function getShortestColumnIndex(heights: number[]): number {
	let shortest = 0;
	for (let i = 1; i < heights.length; i++) {
		if (heights[i] < heights[shortest]) {
			shortest = i;
		}
	}
	return shortest;
}

function initGallery() {
	document.documentElement.classList.add('js');
	const dataEl = document.getElementById('gallery-data');
	if (!dataEl?.textContent) return;

	const { scenes, photos } = JSON.parse(dataEl.textContent) as ClientPayload;
	if (!scenes.length) return;

	const sceneMap = new Map<string, SceneMeta>(scenes.map((s) => [s.slug, s]));
	const photosByScene = new Map<string, PhotoItem[]>();
	for (const scene of scenes) {
		photosByScene.set(scene.slug, []);
	}
	for (const photo of photos) {
		photosByScene.get(photo.scene)?.push(photo);
	}

	const heroEl = document.querySelector<HTMLElement>('[data-hero]');
	const stickyNav = document.querySelector<HTMLElement>('[data-sticky-nav]');
	const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-scene-link]'));
	const sheetLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-sheet-link]'));
	const mobileCurrentLabel = document.querySelector<HTMLElement>('[data-mobile-current-chapter]');
	const mobileFloatingBar = document.querySelector<HTMLElement>('[data-mobile-floating]');
	const chapterSheet = document.querySelector<HTMLDialogElement>('[data-chapter-sheet]');
	const openSheetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-open-chapter-sheet]'));
	const closeSheetBtn = document.querySelector<HTMLButtonElement>('[data-close-chapter-sheet]');
	const chapters = Array.from(document.querySelectorAll<HTMLElement>('[data-scene-chapter]'));
	const galleryMain = document.getElementById('galeria');

	const dialog = document.querySelector<HTMLDialogElement>('[data-lightbox]');
	const lbMedia = document.querySelector<HTMLElement>('[data-lightbox-media]');
	const lbFilename = document.querySelector<HTMLElement>('[data-lightbox-filename]');
	const lbCopyBtn = document.querySelector<HTMLButtonElement>('[data-lightbox-copy]');
	const lbCopied = document.querySelector<HTMLElement>('[data-lightbox-copied]');
	const lbDownload = document.querySelector<HTMLAnchorElement>('[data-lightbox-download]');
	const lbClose = document.querySelector<HTMLButtonElement>('[data-lightbox-close]');
	const lbPrev = document.querySelector<HTMLButtonElement>('[data-lightbox-prev]');
	const lbNext = document.querySelector<HTMLButtonElement>('[data-lightbox-next]');
	const lbStage = document.querySelector<HTMLElement>('[data-lightbox-stage]');

	let activePhotoIndex = -1;
	let copiedTimer: number | undefined;
	let isJumping = false;
	let jumpTimer: number | undefined;

	// Compact sticky nav via GPU transform (zero layout reflow / zero flicker) + mobile floating "Ir a" pill
	let lastScrollY = window.scrollY;
	let isPastHero = false;

	function updateNavFoldOffset() {
		if (!stickyNav) return;
		const tabsRow = stickyNav.querySelector<HTMLElement>('.sticky-nav__tabs-row');
		if (!tabsRow) return;
		const navRect = stickyNav.getBoundingClientRect();
		const tabsRect = tabsRow.getBoundingClientRect();
		const offset = Math.max(0, Math.round(tabsRect.top - navRect.top - 10));
		stickyNav.style.setProperty('--nav-fold-offset', `${offset}px`);
	}

	updateNavFoldOffset();
	window.addEventListener('resize', updateNavFoldOffset, { passive: true });

	function updateMobileChrome(direction: 'up' | 'down') {
		if (!stickyNav) return;
		stickyNav.dataset.scrollDir = direction;
		if (mobileFloatingBar) {
			mobileFloatingBar.dataset.visible = isPastHero && direction === 'down' ? 'true' : 'false';
		}
	}

	if (heroEl && stickyNav) {
		const heroObserver = new IntersectionObserver(
			(entries) => {
				const isHeroVisible = entries[0]?.isIntersecting ?? true;
				isPastHero = !isHeroVisible;
				stickyNav.dataset.scrolled = isHeroVisible ? 'false' : 'true';
				if (isHeroVisible) {
					stickyNav.dataset.scrollDir = 'up';
					if (mobileFloatingBar) mobileFloatingBar.dataset.visible = 'false';
				}
			},
			{ threshold: 0.05 }
		);
		heroObserver.observe(heroEl);
	}

	window.addEventListener(
		'scroll',
		() => {
			if (isJumping) {
				lastScrollY = window.scrollY;
				return;
			}
			const currentY = window.scrollY;
			const delta = currentY - lastScrollY;
			if (Math.abs(delta) < 24) return;
			updateMobileChrome(delta > 0 ? 'down' : 'up');
			lastScrollY = currentY;
		},
		{ passive: true }
	);

	// Highlight active chapter in desktop nav, mobile sheet, and mobile current-chapter label
	function setActiveNav(slug: string) {
		for (const link of navLinks) {
			if (link.dataset.sceneLink === slug) {
				link.setAttribute('aria-current', 'location');
			} else {
				link.removeAttribute('aria-current');
			}
		}
		for (const link of sheetLinks) {
			if (link.dataset.sheetLink === slug) {
				link.setAttribute('aria-current', 'location');
			} else {
				link.removeAttribute('aria-current');
			}
		}
		if (mobileCurrentLabel) {
			const scene = sceneMap.get(slug);
			if (scene) mobileCurrentLabel.textContent = scene.title;
		}
	}

	// Mobile "Ir a" bottom sheet interactions
	for (const btn of openSheetButtons) {
		btn.addEventListener('click', () => {
			if (chapterSheet && !chapterSheet.open) {
				chapterSheet.showModal();
				chapterSheet.focus({ preventScroll: true });
			}
		});
	}

	closeSheetBtn?.addEventListener('click', () => {
		if (chapterSheet?.open) chapterSheet.close();
	});

	chapterSheet?.addEventListener('click', (event) => {
		if (event.target === chapterSheet) {
			chapterSheet.close();
		}
	});

	for (const link of sheetLinks) {
		link.addEventListener('click', (event) => {
			const slug = link.dataset.sheetLink;
			if (!slug) return;
			event.preventDefault();
			if (chapterSheet?.open) chapterSheet.close();
			jumpToChapter(slug);
		});
	}

	if (chapters.length) {
		const chapterObserver = new IntersectionObserver(
			(entries) => {
				if (isJumping) return;
				const visible = entries
					.filter((e) => e.isIntersecting)
					.sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
				const topChapter = visible[0]?.target as HTMLElement | undefined;
				const slug = topChapter?.dataset.sceneChapter;
				if (slug) {
					setActiveNav(slug);
				}
			},
			{ rootMargin: '-18% 0px -65% 0px', threshold: 0 }
		);
		for (const chapter of chapters) {
			chapterObserver.observe(chapter);
		}
	}

	// Reliable jump navigation: jump cleanly without triggering intermediate chapter expansion
	function jumpToChapter(slug: string) {
		const target = document.getElementById(slug);
		if (!target) return;

		isJumping = true;
		window.clearTimeout(jumpTimer);
		setActiveNav(slug);

		if (stickyNav) {
			stickyNav.dataset.scrolled = 'true';
		}

		const scrollToTarget = () => {
			const visibleNavBottom = stickyNav ? Math.max(0, stickyNav.getBoundingClientRect().bottom) : 72;
			const offset = Math.max(64, visibleNavBottom);
			const targetTop = target.getBoundingClientRect().top + window.scrollY - offset - 16;
			window.scrollTo({ top: Math.max(0, targetTop), behavior: 'instant' });
		};

		scrollToTarget();

		if (window.location.hash !== `#${slug}`) {
			window.history.replaceState({}, '', `#${slug}`);
		}

		requestAnimationFrame(() => {
			scrollToTarget();
			appendBatchForScene(slug);
			jumpTimer = window.setTimeout(() => {
				isJumping = false;
			}, 250);
		});
	}

	for (const link of navLinks) {
		link.addEventListener('click', (event) => {
			const slug = link.dataset.sceneLink;
			if (!slug) return;
			event.preventDefault();
			jumpToChapter(slug);
		});
	}

	// True shortest-column masonry + progressive loading across 1,065 photos
	const masonryMediaQuery = window.matchMedia(MASONRY_BREAKPOINT);
	const masonryByScene = new Map<string, SceneMasonryState>();

	function buildMasonryState(grid: HTMLElement, targetCols: number): SceneMasonryState {
		const gapRatio = getGapRatio(grid, targetCols);
		const existingCols = Array.from(grid.querySelectorAll<HTMLElement>(':scope > [data-mosaic-col]'));
		const existingTiles = Array.from(grid.querySelectorAll<HTMLButtonElement>('.photo-tile'));

		if (existingCols.length === targetCols && grid.dataset.cols === String(targetCols)) {
			const heights = existingCols.map((col) => {
				let sum = 0;
				for (const tile of col.querySelectorAll<HTMLElement>('.photo-tile')) {
					const ratio = Number.parseFloat(tile.dataset.photoRatio ?? '1') || 1;
					sum += ratio + gapRatio;
				}
				return sum;
			});
			return {
				grid,
				cols: existingCols,
				heights,
				colCount: targetCols,
				renderedCount: existingTiles.length,
			};
		}

		existingTiles.sort(
			(a, b) =>
				(Number.parseInt(a.dataset.photoIndex ?? '0', 10) || 0) -
				(Number.parseInt(b.dataset.photoIndex ?? '0', 10) || 0)
		);

		const cols: HTMLElement[] = [];
		const fragments: DocumentFragment[] = [];
		const heights = new Array<number>(targetCols).fill(0);

		for (let c = 0; c < targetCols; c++) {
			const col = document.createElement('div');
			col.className = 'mosaic-col';
			col.dataset.mosaicCol = '';
			cols.push(col);
			fragments.push(document.createDocumentFragment());
		}

		for (const tile of existingTiles) {
			const shortest = getShortestColumnIndex(heights);
			const ratio = Number.parseFloat(tile.dataset.photoRatio ?? '1') || 1;
			fragments[shortest].appendChild(tile);
			heights[shortest] += ratio + gapRatio;
		}

		for (let c = 0; c < targetCols; c++) {
			cols[c].appendChild(fragments[c]);
		}

		grid.dataset.cols = String(targetCols);
		grid.replaceChildren(...cols);

		return {
			grid,
			cols,
			heights,
			colCount: targetCols,
			renderedCount: existingTiles.length,
		};
	}

	const initialCols = getColumnCount(masonryMediaQuery);
	for (const scene of scenes) {
		const grid = document.querySelector<HTMLElement>(`[data-scene-grid="${scene.slug}"]`);
		if (!grid) continue;
		masonryByScene.set(scene.slug, buildMasonryState(grid, initialCols));
	}

	masonryMediaQuery.addEventListener('change', () => {
		const nextCols = getColumnCount(masonryMediaQuery);
		for (const [slug, state] of masonryByScene) {
			if (state.colCount !== nextCols) {
				masonryByScene.set(slug, buildMasonryState(state.grid, nextCols));
			}
		}
	});

	function appendBatchForScene(slug: string) {
		const state = masonryByScene.get(slug);
		const scenePhotos = photosByScene.get(slug) ?? [];
		const sceneTitle = sceneMap.get(slug)?.title ?? '';
		const current = state?.renderedCount ?? 0;

		if (!state || current >= scenePhotos.length) {
			const sentinel = document.querySelector<HTMLElement>(`[data-scene-sentinel="${slug}"]`);
			sentinel?.remove();
			return;
		}

		const end = Math.min(current + BATCH_SIZE, scenePhotos.length);
		const gapRatio = getGapRatio(state.grid, state.colCount);
		const fragments = Array.from({ length: state.colCount }, () =>
			document.createDocumentFragment()
		);

		for (let i = current; i < end; i++) {
			const photo = scenePhotos[i];
			const tile = createTileElement(photo, i, sceneTitle);
			const shortest = getShortestColumnIndex(state.heights);
			const ratio = photo.width > 0 ? photo.height / photo.width : 1;
			fragments[shortest].appendChild(tile);
			state.heights[shortest] += ratio + gapRatio;
		}

		for (let c = 0; c < state.colCount; c++) {
			if (fragments[c].childNodes.length) {
				state.cols[c].appendChild(fragments[c]);
			}
		}

		state.renderedCount = end;

		if (end >= scenePhotos.length) {
			const sentinel = document.querySelector<HTMLElement>(`[data-scene-sentinel="${slug}"]`);
			sentinel?.remove();
		}
	}

	const sentinels = Array.from(document.querySelectorAll<HTMLElement>('[data-scene-sentinel]'));
	if (sentinels.length) {
		const sentinelObserver = new IntersectionObserver(
			(entries) => {
				if (isJumping) return;
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const slug = (entry.target as HTMLElement).dataset.sceneSentinel;
					if (slug) {
						appendBatchForScene(slug);
					}
				}
			},
			{ rootMargin: '900px 0px' }
		);
		for (const sentinel of sentinels) {
			sentinelObserver.observe(sentinel);
		}
	}

	// Lightbox across the entire continuous wedding gallery
	function syncUrl(photoNum: number | null) {
		const url = new URL(window.location.href);
		if (photoNum != null) {
			url.searchParams.set('photo', String(photoNum));
		} else {
			url.searchParams.delete('photo');
		}
		window.history.replaceState({}, '', url);
	}

	const loadedFullUrls = new Set<string>();
	let lightboxRenderToken = 0;

	function preloadImage(src: string) {
		if (loadedFullUrls.has(src)) return;
		const img = new Image();
		img.decoding = 'async';
		img.onload = () => {
			loadedFullUrls.add(src);
		};
		img.src = src;
	}

	function renderLightboxPhoto(index: number) {
		if (!photos.length || !lbMedia) return;
		const wrappedIndex = ((index % photos.length) + photos.length) % photos.length;
		activePhotoIndex = wrappedIndex;
		const token = ++lightboxRenderToken;
		const photo = photos[wrappedIndex];
		const sceneTitle = sceneMap.get(photo.scene)?.title ?? '';

		let lbImg = lbMedia.querySelector<HTMLImageElement>('img.lightbox__img');
		if (!lbImg) {
			lbImg = document.createElement('img');
			lbImg.className = 'lightbox__img';
			lbImg.decoding = 'async';
			lbMedia.replaceChildren(lbImg);
		}
		lbImg.alt = `${sceneTitle}, ${photo.filename}`;
		lbImg.width = photo.width;
		lbImg.height = photo.height;

		if (loadedFullUrls.has(photo.fullSrc)) {
			lbImg.src = photo.fullSrc;
		} else {
			// Show grid thumbnail immediately so rapid taps feel instant, then upgrade to full resolution
			lbImg.src = photo.gridSrc;
			const fullImg = new Image();
			fullImg.decoding = 'async';
			fullImg.onload = () => {
				loadedFullUrls.add(photo.fullSrc);
				if (token === lightboxRenderToken && lbImg) {
					lbImg.src = photo.fullSrc;
				}
			};
			fullImg.src = photo.fullSrc;
		}

		if (lbFilename) {
			lbFilename.textContent = photo.filename;
		}
		if (lbDownload) {
			lbDownload.href = photo.fullSrc;
			lbDownload.setAttribute('download', photo.filename);
		}
		if (lbCopied) {
			lbCopied.textContent = '';
		}

		syncUrl(photo.num);

		for (const offset of [1, -1, 2, -2]) {
			const neighbor = photos[(wrappedIndex + offset + photos.length) % photos.length];
			if (neighbor) preloadImage(neighbor.fullSrc);
		}
	}

	function openLightboxByIndex(index: number) {
		if (!dialog || index < 0 || index >= photos.length) return;
		renderLightboxPhoto(index);
		if (!dialog.open) {
			dialog.showModal();
			dialog.focus({ preventScroll: true });
		}
	}

	function closeLightbox() {
		if (dialog?.open) {
			dialog.close();
		}
	}

	galleryMain?.addEventListener('click', (event) => {
		const tile = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-photo-id]');
		if (!tile) return;
		const id = tile.dataset.photoId;
		const index = photos.findIndex((p) => p.id === id);
		if (index !== -1) {
			openLightboxByIndex(index);
		}
	});

	lbClose?.addEventListener('click', () => closeLightbox());
	lbPrev?.addEventListener('click', () => renderLightboxPhoto(activePhotoIndex - 1));
	lbNext?.addEventListener('click', () => renderLightboxPhoto(activePhotoIndex + 1));

	lbCopyBtn?.addEventListener('click', async () => {
		const filename = lbFilename?.textContent?.trim();
		if (!filename) return;
		try {
			await navigator.clipboard.writeText(filename);
			if (lbCopied) {
				lbCopied.textContent = 'Copiado';
				window.clearTimeout(copiedTimer);
				copiedTimer = window.setTimeout(() => {
					if (lbCopied) lbCopied.textContent = '';
				}, 1800);
			}
		} catch {
			// Clipboard unavailable
		}
	});

	dialog?.addEventListener('close', () => {
		activePhotoIndex = -1;
		lbMedia?.replaceChildren();
		syncUrl(null);
	});

	dialog?.addEventListener('keydown', (event) => {
		if (!dialog.open) return;
		if (event.key === 'ArrowRight') {
			event.preventDefault();
			renderLightboxPhoto(activePhotoIndex + 1);
		} else if (event.key === 'ArrowLeft') {
			event.preventDefault();
			renderLightboxPhoto(activePhotoIndex - 1);
		}
	});

	let touchStartX = 0;
	let touchStartY = 0;
	let trackSwipe = false;

	lbStage?.addEventListener(
		'touchstart',
		(event) => {
			const target = event.target as HTMLElement | null;
			if (event.touches.length !== 1 || target?.closest('button, a')) {
				trackSwipe = false;
				return;
			}
			trackSwipe = true;
			touchStartX = event.touches[0]?.clientX ?? 0;
			touchStartY = event.touches[0]?.clientY ?? 0;
		},
		{ passive: true }
	);
	lbStage?.addEventListener(
		'touchend',
		(event) => {
			if (!trackSwipe) return;
			trackSwipe = false;
			const endX = event.changedTouches[0]?.clientX ?? 0;
			const endY = event.changedTouches[0]?.clientY ?? 0;
			const deltaX = endX - touchStartX;
			const deltaY = endY - touchStartY;
			if (Math.abs(deltaX) > 48 && Math.abs(deltaX) > Math.abs(deltaY) * 1.2) {
				renderLightboxPhoto(deltaX < 0 ? activePhotoIndex + 1 : activePhotoIndex - 1);
			}
		},
		{ passive: true }
	);

	// Deep-link photo (?photo=...)
	const params = new URLSearchParams(window.location.search);
	const initialPhotoParam = params.get('photo');
	if (initialPhotoParam) {
		const targetNum = Number.parseInt(initialPhotoParam, 10);
		const idx = photos.findIndex((p) => p.num === targetNum);
		if (idx !== -1) {
			openLightboxByIndex(idx);
		}
	}
}

if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', initGallery);
} else {
	initGallery();
}
