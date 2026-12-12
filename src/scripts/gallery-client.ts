import type { PersonCluster, PhotoItem, SceneMeta } from '../types/gallery';

interface ClientPayload {
	scenes: SceneMeta[];
	photos: PhotoItem[];
	people?: PersonCluster[];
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

function formatPhotoCount(count: number): string {
	return `${count} ${count === 1 ? 'fotografía' : 'fotografías'}`;
}

function initGallery() {
	document.documentElement.classList.add('js');
	const dataEl = document.getElementById('gallery-data');
	if (!dataEl?.textContent) return;

	const payload = JSON.parse(dataEl.textContent) as ClientPayload;
	const { scenes, photos } = payload;
	const people = payload.people ?? [];
	if (!scenes.length) return;

	const sceneMap = new Map<string, SceneMeta>(scenes.map((s) => [s.slug, s]));
	const allPhotosByScene = new Map<string, PhotoItem[]>();
	for (const scene of scenes) {
		allPhotosByScene.set(scene.slug, []);
	}
	for (const photo of photos) {
		allPhotosByScene.get(photo.scene)?.push(photo);
	}

	const personById = new Map<string, PersonCluster>(people.map((p) => [p.id, p]));
	const personPhotoSets = new Map<string, Set<string>>(
		people.map((p) => [p.id, new Set(p.photoIds)])
	);

	// Active filtered state (defaults to full gallery)
	const selectedPersonIds = new Set<string>();
	let activePhotos: PhotoItem[] = photos;
	let activePhotosByScene = new Map<string, PhotoItem[]>(allPhotosByScene);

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
	const chapterBySlug = new Map<string, HTMLElement>(
		chapters.map((el) => [el.dataset.sceneChapter ?? '', el])
	);
	const galleryMain = document.getElementById('galeria');

	// People filter UI elements
	const peopleSheet = document.querySelector<HTMLDialogElement>('[data-people-sheet]');
	const openPeopleButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-open-people-sheet]'));
	const closePeopleBtn = document.querySelector<HTMLButtonElement>('[data-close-people-sheet]');
	const peopleClearBtn = document.querySelector<HTMLButtonElement>('[data-people-clear]');
	const peopleApplyBtn = document.querySelector<HTMLButtonElement>('[data-people-apply]');
	const peopleSubtitle = document.querySelector<HTMLElement>('[data-people-subtitle]');
	const peopleBadges = Array.from(document.querySelectorAll<HTMLElement>('[data-people-badge]'));
	const personCards = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-person-id]'));
	const filterBar = document.querySelector<HTMLElement>('[data-filter-bar]');
	const filterAvatars = document.querySelector<HTMLElement>('[data-filter-avatars]');
	const filterSummary = document.querySelector<HTMLElement>('[data-filter-summary]');
	const filterClearBtn = document.querySelector<HTMLButtonElement>('[data-filter-clear]');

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

	// Compact sticky nav via GPU transform (zero layout reflow / zero flicker) + mobile floating pill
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
					.filter((e) => e.isIntersecting && !(e.target as HTMLElement).hidden)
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

	// Reliable jump navigation
	function jumpToChapter(slug: string) {
		const target = document.getElementById(slug);
		if (!target || target.hidden) return;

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
			window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}#${slug}`);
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

	// True shortest-column masonry + progressive loading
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

	function ensureSentinel(slug: string, needed: boolean) {
		const chapter = chapterBySlug.get(slug);
		if (!chapter) return;
		let sentinel = chapter.querySelector<HTMLElement>(`[data-scene-sentinel="${slug}"]`);

		if (!needed) {
			if (sentinel) {
				sentinelObserver.unobserve(sentinel);
				sentinel.remove();
			}
			return;
		}

		if (!sentinel) {
			sentinel = document.createElement('div');
			sentinel.className = 'scene-sentinel';
			sentinel.dataset.sceneSentinel = slug;
			sentinel.setAttribute('aria-hidden', 'true');
			chapter.appendChild(sentinel);
			sentinelObserver.observe(sentinel);
		}
	}

	function appendBatchForScene(slug: string) {
		const state = masonryByScene.get(slug);
		const scenePhotos = activePhotosByScene.get(slug) ?? [];
		const sceneTitle = sceneMap.get(slug)?.title ?? '';
		const current = state?.renderedCount ?? 0;

		if (!state || current >= scenePhotos.length) {
			ensureSentinel(slug, false);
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
			ensureSentinel(slug, false);
		}
	}

	function resetSceneMasonry(slug: string, scenePhotos: PhotoItem[], initialLimit: number) {
		const state = masonryByScene.get(slug);
		if (!state) return;

		const colCount = getColumnCount(masonryMediaQuery);
		const cols: HTMLElement[] = [];
		const fragments: DocumentFragment[] = [];
		const heights = new Array<number>(colCount).fill(0);

		for (let c = 0; c < colCount; c++) {
			const col = document.createElement('div');
			col.className = 'mosaic-col';
			col.dataset.mosaicCol = '';
			cols.push(col);
			fragments.push(document.createDocumentFragment());
		}

		const sceneTitle = sceneMap.get(slug)?.title ?? '';
		const gapRatio = getGapRatio(state.grid, colCount);
		const count = Math.min(initialLimit, scenePhotos.length);

		for (let i = 0; i < count; i++) {
			const photo = scenePhotos[i];
			const tile = createTileElement(photo, i, sceneTitle);
			const shortest = getShortestColumnIndex(heights);
			const ratio = photo.width > 0 ? photo.height / photo.width : 1;
			fragments[shortest].appendChild(tile);
			heights[shortest] += ratio + gapRatio;
		}

		for (let c = 0; c < colCount; c++) {
			cols[c].appendChild(fragments[c]);
		}

		state.grid.dataset.cols = String(colCount);
		state.grid.replaceChildren(...cols);
		state.cols = cols;
		state.heights = heights;
		state.colCount = colCount;
		state.renderedCount = count;

		ensureSentinel(slug, count < scenePhotos.length);
	}

	for (const sentinel of document.querySelectorAll<HTMLElement>('[data-scene-sentinel]')) {
		sentinelObserver.observe(sentinel);
	}

	// People filtering (in-memory intersection across static face clusters)
	function syncUrlParams(photoNum?: number | null) {
		const url = new URL(window.location.href);
		if (photoNum !== undefined) {
			if (photoNum != null) {
				url.searchParams.set('photo', String(photoNum));
			} else {
				url.searchParams.delete('photo');
			}
		}
		if (selectedPersonIds.size > 0) {
			url.searchParams.set('people', Array.from(selectedPersonIds).join(','));
		} else {
			url.searchParams.delete('people');
		}
		window.history.replaceState({}, '', url);
	}

	function computeMatchingPhotoIds(ids: Set<string>): Set<string> | null {
		if (ids.size === 0) return null;
		const sets: Set<string>[] = [];
		for (const id of ids) {
			const s = personPhotoSets.get(id);
			if (!s) return new Set();
			sets.push(s);
		}
		sets.sort((a, b) => a.size - b.size);
		const [smallest, ...rest] = sets;
		const intersection = new Set<string>();
		for (const photoId of smallest) {
			if (rest.every((s) => s.has(photoId))) {
				intersection.add(photoId);
			}
		}
		return intersection;
	}

	function updatePeopleSheetUI() {
		if (!people.length) return;
		const matchedIds = computeMatchingPhotoIds(selectedPersonIds);
		const matchCount = matchedIds ? matchedIds.size : photos.length;

		for (const card of personCards) {
			const pid = card.dataset.personId;
			if (!pid) continue;
			const person = personById.get(pid);
			const countEl = card.querySelector<HTMLElement>('[data-person-count]');
			const isSelected = selectedPersonIds.has(pid);

			card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

			if (!matchedIds || isSelected) {
				card.disabled = false;
				if (countEl && person) {
					countEl.textContent = String(person.count);
				}
			} else {
				const pSet = personPhotoSets.get(pid);
				let overlap = 0;
				if (pSet) {
					for (const photoId of matchedIds) {
						if (pSet.has(photoId)) overlap++;
					}
				}
				card.disabled = overlap === 0;
				if (countEl) {
					countEl.textContent = String(overlap);
				}
			}
		}

		if (peopleClearBtn) {
			peopleClearBtn.hidden = selectedPersonIds.size === 0;
		}
		if (peopleSubtitle) {
			if (selectedPersonIds.size === 0) {
				peopleSubtitle.textContent = 'Selecciona una o varias caras para filtrar la galería';
			} else {
				const pLabel = selectedPersonIds.size === 1 ? '1 persona' : `${selectedPersonIds.size} personas`;
				peopleSubtitle.textContent = `${pLabel} · ${formatPhotoCount(matchCount)} en común`;
			}
		}
		if (peopleApplyBtn) {
			peopleApplyBtn.textContent = `Ver ${formatPhotoCount(matchCount)}`;
		}
	}

	function renderFilterBar() {
		if (!filterBar) return;
		const count = selectedPersonIds.size;
		filterBar.hidden = count === 0;

		for (const btn of openPeopleButtons) {
			btn.dataset.active = count > 0 ? 'true' : 'false';
		}
		for (const badge of peopleBadges) {
			badge.hidden = count === 0;
			badge.textContent = String(count);
		}

		if (count === 0) return;

		if (filterAvatars) {
			const frag = document.createDocumentFragment();
			for (const pid of selectedPersonIds) {
				const person = personById.get(pid);
				if (!person) continue;
				const chip = document.createElement('button');
				chip.type = 'button';
				chip.className = 'filter-bar__chip';
				chip.setAttribute('aria-label', `Quitar filtro de ${person.name || 'persona'}`);
				chip.addEventListener('click', () => {
					selectedPersonIds.delete(pid);
					applyPeopleFilter();
				});

				const img = document.createElement('img');
				img.className = 'filter-bar__avatar';
				img.src = person.avatarSrc;
				img.alt = '';
				img.width = 40;
				img.height = 40;

				const removeIcon = document.createElement('span');
				removeIcon.className = 'filter-bar__chip-x';
				removeIcon.setAttribute('aria-hidden', 'true');
				removeIcon.textContent = '×';

				chip.append(img);
				if (person.name) {
					const nameSpan = document.createElement('span');
					nameSpan.className = 'filter-bar__chip-name';
					nameSpan.textContent = person.name;
					chip.append(nameSpan);
				}
				chip.append(removeIcon);
				frag.appendChild(chip);
			}
			filterAvatars.replaceChildren(frag);
		}

		if (filterSummary) {
			filterSummary.textContent = `Mostrando ${formatPhotoCount(activePhotos.length)}`;
		}
	}

	function applyPeopleFilter({ scrollToGallery = false } = {}) {
		const matchedIds = computeMatchingPhotoIds(selectedPersonIds);
		activePhotos = matchedIds ? photos.filter((p) => matchedIds.has(p.id)) : photos;

		const nextByScene = new Map<string, PhotoItem[]>();
		for (const scene of scenes) {
			nextByScene.set(scene.slug, []);
		}
		for (const photo of activePhotos) {
			nextByScene.get(photo.scene)?.push(photo);
		}
		activePhotosByScene = nextByScene;

		let firstVisibleSlug: string | null = null;
		const isFiltered = selectedPersonIds.size > 0;

		for (let i = 0; i < scenes.length; i++) {
			const scene = scenes[i];
			const scenePhotos = activePhotosByScene.get(scene.slug) ?? [];
			const chapter = chapterBySlug.get(scene.slug);
			const isEmpty = scenePhotos.length === 0;

			if (!isEmpty && !firstVisibleSlug) {
				firstVisibleSlug = scene.slug;
			}

			if (chapter) {
				chapter.hidden = isEmpty;
				const metaEl = chapter.querySelector<HTMLElement>('.scene-banner__meta');
				if (metaEl) {
					metaEl.textContent = formatPhotoCount(scenePhotos.length);
				}
			}

			// Update desktop tab & mobile sheet entry visibility and counts
			for (const link of navLinks) {
				if (link.dataset.sceneLink !== scene.slug) continue;
				link.hidden = isEmpty;
				const countEl = link.querySelector<HTMLElement>('.scene-tab__count');
				if (countEl) countEl.textContent = String(scenePhotos.length);
			}
			for (const link of sheetLinks) {
				if (link.dataset.sheetLink !== scene.slug) continue;
				const li = link.closest('li');
				if (li) li.hidden = isEmpty;
				const countEl = link.querySelector<HTMLElement>('.scene-tab__count');
				if (countEl) countEl.textContent = String(scenePhotos.length);
			}

			if (!isEmpty) {
				const initialLimit = isFiltered ? BATCH_SIZE : i === 0 ? 18 : 6;
				resetSceneMasonry(scene.slug, scenePhotos, initialLimit);
			} else {
				ensureSentinel(scene.slug, false);
			}
		}

		if (firstVisibleSlug) {
			setActiveNav(firstVisibleSlug);
		}

		updatePeopleSheetUI();
		renderFilterBar();
		syncUrlParams();

		if (scrollToGallery && galleryMain) {
			const visibleNavBottom = stickyNav ? Math.max(0, stickyNav.getBoundingClientRect().bottom) : 72;
			const targetTop = galleryMain.getBoundingClientRect().top + window.scrollY - Math.max(64, visibleNavBottom) - 12;
			window.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
		}
	}

	// People dialog interactions
	for (const btn of openPeopleButtons) {
		btn.addEventListener('click', () => {
			if (peopleSheet && !peopleSheet.open) {
				updatePeopleSheetUI();
				peopleSheet.showModal();
				peopleSheet.focus({ preventScroll: true });
			}
		});
	}

	closePeopleBtn?.addEventListener('click', () => {
		if (peopleSheet?.open) peopleSheet.close();
	});

	peopleSheet?.addEventListener('click', (event) => {
		if (event.target === peopleSheet) {
			peopleSheet.close();
		}
	});

	for (const card of personCards) {
		card.addEventListener('click', () => {
			const pid = card.dataset.personId;
			if (!pid) return;
			if (selectedPersonIds.has(pid)) {
				selectedPersonIds.delete(pid);
			} else {
				selectedPersonIds.add(pid);
			}
			updatePeopleSheetUI();
		});
	}

	peopleClearBtn?.addEventListener('click', () => {
		selectedPersonIds.clear();
		updatePeopleSheetUI();
	});

	peopleApplyBtn?.addEventListener('click', () => {
		if (peopleSheet?.open) peopleSheet.close();
		applyPeopleFilter({ scrollToGallery: true });
	});

	filterClearBtn?.addEventListener('click', () => {
		selectedPersonIds.clear();
		applyPeopleFilter({ scrollToGallery: false });
	});

	// Lightbox across the active (full or filtered) gallery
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
		if (!activePhotos.length || !lbMedia) return;
		const wrappedIndex = ((index % activePhotos.length) + activePhotos.length) % activePhotos.length;
		activePhotoIndex = wrappedIndex;
		const token = ++lightboxRenderToken;
		const photo = activePhotos[wrappedIndex];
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

		syncUrlParams(photo.num);

		for (const offset of [1, -1, 2, -2]) {
			const neighbor = activePhotos[(wrappedIndex + offset + activePhotos.length) % activePhotos.length];
			if (neighbor) preloadImage(neighbor.fullSrc);
		}
	}

	function openLightboxByIndex(index: number) {
		if (!dialog || index < 0 || index >= activePhotos.length) return;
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
		const index = activePhotos.findIndex((p) => p.id === id);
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
		syncUrlParams(null);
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

	// Restore deep-linked people filter (?people=p-1,p-2) before deep-linked photo (?photo=...)
	const params = new URLSearchParams(window.location.search);
	const initialPeopleParam = params.get('people');
	if (initialPeopleParam && people.length) {
		for (const rawId of initialPeopleParam.split(',')) {
			const id = rawId.trim();
			if (personById.has(id)) {
				selectedPersonIds.add(id);
			}
		}
		if (selectedPersonIds.size > 0) {
			applyPeopleFilter({ scrollToGallery: false });
		}
	}

	const initialPhotoParam = params.get('photo');
	if (initialPhotoParam) {
		const targetNum = Number.parseInt(initialPhotoParam, 10);
		const idx = activePhotos.findIndex((p) => p.num === targetNum);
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
