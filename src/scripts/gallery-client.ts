import type { PhotoItem, SceneMeta } from '../types/gallery';

interface ClientPayload {
	scenes: SceneMeta[];
	photos: PhotoItem[];
}

const BATCH_SIZE = 30;

function isFeaturedTile(photo: PhotoItem, index: number): boolean {
	return photo.orientation === 'landscape' && index > 0 && index % 6 === 2;
}

function createTileElement(photo: PhotoItem, index: number, sceneTitle: string): HTMLButtonElement {
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'photo-tile';
	btn.dataset.photoId = photo.id;
	btn.dataset.featured = isFeaturedTile(photo, index) ? 'true' : 'false';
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

	// Progressive loading per chapter so continuous scrolling stays fast across 1,065 photos
	const renderedByScene = new Map<string, number>();
	for (const scene of scenes) {
		const grid = document.querySelector<HTMLElement>(`[data-scene-grid="${scene.slug}"]`);
		renderedByScene.set(scene.slug, grid ? grid.children.length : 0);
	}

	function appendBatchForScene(slug: string) {
		const grid = document.querySelector<HTMLElement>(`[data-scene-grid="${slug}"]`);
		const scenePhotos = photosByScene.get(slug) ?? [];
		const sceneTitle = sceneMap.get(slug)?.title ?? '';
		const current = renderedByScene.get(slug) ?? 0;

		if (!grid || current >= scenePhotos.length) {
			const sentinel = document.querySelector<HTMLElement>(`[data-scene-sentinel="${slug}"]`);
			sentinel?.remove();
			return;
		}

		const end = Math.min(current + BATCH_SIZE, scenePhotos.length);
		const frag = document.createDocumentFragment();
		for (let i = current; i < end; i++) {
			frag.appendChild(createTileElement(scenePhotos[i], i, sceneTitle));
		}
		grid.appendChild(frag);
		renderedByScene.set(slug, end);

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

	function preloadImage(src: string) {
		const img = new Image();
		img.decoding = 'async';
		img.src = src;
	}

	function renderLightboxPhoto(index: number) {
		if (!photos.length || !lbMedia) return;
		const wrappedIndex = ((index % photos.length) + photos.length) % photos.length;
		activePhotoIndex = wrappedIndex;
		const photo = photos[wrappedIndex];
		const sceneTitle = sceneMap.get(photo.scene)?.title ?? '';

		let lbImg = lbMedia.querySelector<HTMLImageElement>('img.lightbox__img');
		if (!lbImg) {
			lbImg = document.createElement('img');
			lbImg.className = 'lightbox__img';
			lbImg.decoding = 'async';
			lbMedia.replaceChildren(lbImg);
		}
		lbImg.src = photo.fullSrc;
		lbImg.alt = `${sceneTitle}, ${photo.filename}`;
		lbImg.width = photo.width;
		lbImg.height = photo.height;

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

		const nextPhoto = photos[(wrappedIndex + 1) % photos.length];
		const prevPhoto = photos[(wrappedIndex - 1 + photos.length) % photos.length];
		if (nextPhoto) preloadImage(nextPhoto.fullSrc);
		if (prevPhoto) preloadImage(prevPhoto.fullSrc);
	}

	function openLightboxByIndex(index: number) {
		if (!dialog || index < 0 || index >= photos.length) return;
		renderLightboxPhoto(index);
		if (!dialog.open) {
			dialog.showModal();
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
	lbStage?.addEventListener(
		'touchstart',
		(event) => {
			touchStartX = event.changedTouches[0]?.clientX ?? 0;
		},
		{ passive: true }
	);
	lbStage?.addEventListener(
		'touchend',
		(event) => {
			const endX = event.changedTouches[0]?.clientX ?? 0;
			const delta = endX - touchStartX;
			if (Math.abs(delta) > 48) {
				renderLightboxPhoto(delta < 0 ? activePhotoIndex + 1 : activePhotoIndex - 1);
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
