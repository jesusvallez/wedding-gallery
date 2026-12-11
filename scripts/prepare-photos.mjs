import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const ROOT = process.cwd();
const SOURCE_DIR = path.join(ROOT, 'assets', 'photos');
const PUBLIC_PHOTOS_DIR = path.join(ROOT, 'public', 'photos');
const GRID_DIR = path.join(PUBLIC_PHOTOS_DIR, 'grid');
const FULL_DIR = path.join(PUBLIC_PHOTOS_DIR, 'full');
const MANIFEST_PATH = path.join(ROOT, 'src', 'data', 'gallery.json');

const CONCURRENCY = 6;
const GRID_MAX_EDGE = 900;
const FULL_MAX_EDGE = 2048;

/**
 * Optional manual overrides:
 * - hero: numeric photo id (e.g. 472) or null for automatic selection.
 * - scenes: map of scene slug -> numeric photo id for custom banner covers.
 */
const COVER_OVERRIDES = {
	hero: null,
	scenes: {},
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function extractNumber(filename) {
	const parenMatch = filename.match(/\((\d+)\)/);
	if (parenMatch) return Number.parseInt(parenMatch[1], 10);
	const fallback = filename.match(/(\d+)/);
	return fallback ? Number.parseInt(fallback[1], 10) : Number.MAX_SAFE_INTEGER;
}

function extractLeadingOrder(folderName) {
	const match = folderName.match(/^(\d+)[\s._-]+/);
	return match ? Number.parseInt(match[1], 10) : null;
}

function stripLeadingOrder(folderName) {
	return folderName.replace(/^\d+[\s._-]+/, '').trim() || folderName.trim();
}

function toSlug(name) {
	return stripLeadingOrder(name)
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'gallery';
}

function formatFolderTitle(folderName) {
	const clean = stripLeadingOrder(folderName).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
	// Convert ALL-CAPS folder names to sentence case; preserve mixed-case names as-is.
	if (clean === clean.toUpperCase() && clean !== clean.toLowerCase()) {
		const lower = clean.toLowerCase();
		return lower.charAt(0).toUpperCase() + lower.slice(1);
	}
	return clean;
}

async function isUpToDate(srcPath, destPath) {
	try {
		const [srcStat, destStat] = await Promise.all([fs.stat(srcPath), fs.stat(destPath)]);
		return destStat.mtimeMs >= srcStat.mtimeMs && destStat.size > 0;
	} catch {
		return false;
	}
}

async function runPool(items, concurrency, worker) {
	const results = new Array(items.length);
	let nextIndex = 0;

	async function runner() {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) break;
			results[current] = await worker(items[current], current);
		}
	}

	const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => runner());
	await Promise.all(runners);
	return results;
}

async function discoverScenes() {
	let dirEntries;
	try {
		dirEntries = await fs.readdir(SOURCE_DIR, { withFileTypes: true });
	} catch {
		return [];
	}

	const folders = dirEntries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
	const discovered = [];

	for (const folder of folders) {
		const sceneSrcDir = path.join(SOURCE_DIR, folder.name);
		const entries = await fs.readdir(sceneSrcDir, { withFileTypes: true });
		const files = entries
			.filter(
				(entry) =>
					entry.isFile() &&
					!entry.name.startsWith('.') &&
					IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
			)
			.map((entry) => entry.name)
			.sort((a, b) => {
				const diff = extractNumber(a) - extractNumber(b);
				return diff !== 0 ? diff : a.localeCompare(b, undefined, { numeric: true });
			});

		if (files.length === 0) continue;

		discovered.push({
			folder: folder.name,
			slug: toSlug(folder.name),
			title: formatFolderTitle(folder.name),
			explicitOrder: extractLeadingOrder(folder.name),
			firstPhotoNumber: extractNumber(files[0]),
			files,
		});
	}

	// Sort by explicit numeric folder prefix (e.g. "01-Ceremony"), then by lowest photo number, then alphabetically.
	discovered.sort((a, b) => {
		if (a.explicitOrder !== null && b.explicitOrder !== null && a.explicitOrder !== b.explicitOrder) {
			return a.explicitOrder - b.explicitOrder;
		}
		if (a.explicitOrder !== null && b.explicitOrder === null) return -1;
		if (a.explicitOrder === null && b.explicitOrder !== null) return 1;
		if (a.firstPhotoNumber !== b.firstPhotoNumber) {
			return a.firstPhotoNumber - b.firstPhotoNumber;
		}
		return a.folder.localeCompare(b.folder, undefined, { numeric: true });
	});

	return discovered;
}

async function main() {
	const startTime = Date.now();
	await fs.mkdir(path.dirname(MANIFEST_PATH), { recursive: true });
	await fs.mkdir(GRID_DIR, { recursive: true });
	await fs.mkdir(FULL_DIR, { recursive: true });

	const scenes = await discoverScenes();
	if (scenes.length === 0) {
		console.log(`No photo folders found in ${SOURCE_DIR}. Nothing to process.`);
		return;
	}

	const jobs = [];

	for (const scene of scenes) {
		const sceneSrcDir = path.join(SOURCE_DIR, scene.folder);
		await fs.mkdir(path.join(GRID_DIR, scene.slug), { recursive: true });
		await fs.mkdir(path.join(FULL_DIR, scene.slug), { recursive: true });

		scene.files.forEach((filename, orderIndex) => {
			const numericId = extractNumber(filename);
			const safeNum = numericId === Number.MAX_SAFE_INTEGER ? orderIndex + 1 : numericId;
			const fileSlug = `${String(orderIndex + 1).padStart(4, '0')}-${safeNum}`;
			jobs.push({
				sceneSlug: scene.slug,
				filename,
				numericId: safeNum,
				orderIndex,
				srcPath: path.join(sceneSrcDir, filename),
				gridOut: path.join(GRID_DIR, scene.slug, `${fileSlug}.webp`),
				fullOut: path.join(FULL_DIR, scene.slug, `${fileSlug}.jpg`),
				gridSrc: `/photos/grid/${scene.slug}/${fileSlug}.webp`,
				fullSrc: `/photos/full/${scene.slug}/${fileSlug}.jpg`,
			});
		});
	}

	console.log(`Preparing ${jobs.length} photographs across ${scenes.length} chapters...`);

	let processedCount = 0;
	let skippedCount = 0;

	const photoRecords = await runPool(jobs, CONCURRENCY, async (job) => {
		const [gridFresh, fullFresh] = await Promise.all([
			isUpToDate(job.srcPath, job.gridOut),
			isUpToDate(job.srcPath, job.fullOut),
		]);

		let width;
		let height;

		if (gridFresh && fullFresh) {
			const meta = await sharp(job.fullOut).metadata();
			width = meta.width ?? 1600;
			height = meta.height ?? 1067;
			skippedCount++;
		} else {
			const basePipeline = sharp(job.srcPath, { failOn: 'none' }).rotate();
			const rawMeta = await basePipeline.metadata();
			const rotatedWidth = rawMeta.orientation && rawMeta.orientation >= 5 ? rawMeta.height : rawMeta.width;
			const rotatedHeight = rawMeta.orientation && rawMeta.orientation >= 5 ? rawMeta.width : rawMeta.height;

			if (!gridFresh) {
				await sharp(job.srcPath, { failOn: 'none' })
					.rotate()
					.resize({ width: GRID_MAX_EDGE, height: GRID_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
					.webp({ quality: 80, effort: 4 })
					.toFile(job.gridOut);
			}

			if (!fullFresh) {
				const fullInfo = await sharp(job.srcPath, { failOn: 'none' })
					.rotate()
					.resize({ width: FULL_MAX_EDGE, height: FULL_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
					.jpeg({ quality: 90, progressive: true, mozjpeg: true })
					.toFile(job.fullOut);
				width = fullInfo.width;
				height = fullInfo.height;
			} else {
				width = rotatedWidth ?? 1600;
				height = rotatedHeight ?? 1067;
			}
			processedCount++;
		}

		const done = processedCount + skippedCount;
		if (done % 100 === 0 || done === jobs.length) {
			console.log(`  Progress: ${done}/${jobs.length} (${processedCount} generated, ${skippedCount} cached)`);
		}

		return {
			id: `${job.sceneSlug}-${job.numericId}-${job.orderIndex + 1}`,
			num: job.numericId,
			scene: job.sceneSlug,
			filename: job.filename,
			gridSrc: job.gridSrc,
			fullSrc: job.fullSrc,
			width,
			height,
			orientation: width >= height ? 'landscape' : 'portrait',
		};
	});

	const photosByScene = new Map();
	for (const scene of scenes) {
		photosByScene.set(scene.slug, []);
	}
	for (const photo of photoRecords) {
		photosByScene.get(photo.scene)?.push(photo);
	}

	const scenesManifest = scenes.map((scene) => {
		const scenePhotos = photosByScene.get(scene.slug) ?? [];
		const overrideNum = COVER_OVERRIDES.scenes[scene.slug];
		const bannerPhoto =
			(overrideNum != null && scenePhotos.find((p) => p.num === overrideNum)) ||
			scenePhotos.find((p) => p.orientation === 'landscape') ||
			scenePhotos[0] ||
			null;

		return {
			slug: scene.slug,
			title: scene.title,
			count: scenePhotos.length,
			bannerSrc: bannerPhoto ? bannerPhoto.fullSrc : '',
			bannerWidth: bannerPhoto ? bannerPhoto.width : 1600,
			bannerHeight: bannerPhoto ? bannerPhoto.height : 1067,
		};
	});

	// Pick hero cover from override, otherwise from the middle chapter (typically portraits), or the first photo.
	const middleScene = scenes[Math.floor(scenes.length / 2)];
	const middlePhotos = middleScene ? photosByScene.get(middleScene.slug) ?? photoRecords : photoRecords;
	const heroPhoto =
		(COVER_OVERRIDES.hero != null && photoRecords.find((p) => p.num === COVER_OVERRIDES.hero)) ||
		middlePhotos.find((p) => p.orientation === 'portrait') ||
		middlePhotos[0] ||
		photoRecords[0];

	const rawTitle = (process.env.GALLERY_TITLE || '').trim();
	const title = rawTitle || 'Wedding Gallery';
	const rawDate = (process.env.GALLERY_DATE || '').trim();
	const dateObj = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
		? new Date(...rawDate.split('-').map((n, i) => (i === 1 ? Number(n) - 1 : Number(n))))
		: new Date();
	const dateISO = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
	const dateLabel = new Intl.DateTimeFormat('es-ES', {
		day: 'numeric',
		month: 'long',
		year: 'numeric',
	}).format(dateObj);

	const manifest = {
		title,
		dateISO,
		dateLabel,
		totalPhotos: photoRecords.length,
		hero: heroPhoto
			? {
					src: heroPhoto.fullSrc,
					width: heroPhoto.width,
					height: heroPhoto.height,
					alt: `${title} cover photograph`,
				}
			: null,
		scenes: scenesManifest,
		photos: photoRecords,
	};

	await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest), 'utf8');
	const seconds = ((Date.now() - startTime) / 1000).toFixed(1);
	console.log(`Done in ${seconds}s -> ${MANIFEST_PATH} (${photoRecords.length} photos).`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
