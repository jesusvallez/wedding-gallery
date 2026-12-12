import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { computeIoU, createFaceDetectorOnly, createFaceEngine } from './lib/face-engine.mjs';
import {
	categorizeBlurredFaces,
	clusterFaces,
	findMergeSuggestions,
	normalizeOverrides,
} from './lib/face-clustering.mjs';
import { computeFaceSharpnessBatchFromFile } from './lib/face-sharpness.mjs';

export const ROOT = process.cwd();
export const GALLERY_MANIFEST_PATH = path.join(ROOT, 'src', 'data', 'gallery.json');
export const FACES_MANIFEST_PATH = path.join(ROOT, 'src', 'data', 'faces.json');
export const OVERRIDES_PATH = path.join(ROOT, 'assets', 'face-overrides.json');
export const CACHE_DIR = path.join(ROOT, '.cache');
export const EMBEDDINGS_CACHE_PATH = path.join(CACHE_DIR, 'faces-embeddings.json');
export const AVATAR_CACHE_PATH = path.join(CACHE_DIR, 'avatar-index.json');
export const FACES_PUBLIC_DIR = path.join(ROOT, 'public', 'photos', 'faces');

export const PACK_NAME = (process.env.FACE_MODEL_PACK || 'buffalo_l').trim();
export const SCORE_THRESHOLD = Number.parseFloat(process.env.FACE_SCORE_THRESHOLD || '0.65');
export const MIN_FACE_PX = Number.parseInt(process.env.FACE_MIN_PX || '36', 10);
export const CLUSTER_THRESHOLD = Number.parseFloat(process.env.FACE_CLUSTER_THRESHOLD || '0.45');
export const MIN_PHOTOS = Number.parseInt(process.env.FACE_MIN_PHOTOS || '2', 10);

const AVATAR_SIZE = 160;
const AVATAR_PADDING_RATIO = 0.38;
const CACHE_VERSION = 1;

export async function readJsonSafe(filePath, fallback) {
	try {
		const raw = await fs.readFile(filePath, 'utf8');
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

export async function generateAvatarBuffer(srcImagePath, bbox, size = AVATAR_SIZE) {
	const meta = await sharp(srcImagePath, { failOn: 'none' }).rotate().metadata();
	const imgW = meta.orientation && meta.orientation >= 5 ? meta.height : meta.width;
	const imgH = meta.orientation && meta.orientation >= 5 ? meta.width : meta.height;
	if (!imgW || !imgH) return null;

	const [x1, y1, x2, y2] = bbox;
	const bw = Math.max(1, x2 - x1);
	const bh = Math.max(1, y2 - y1);
	const cx = x1 + bw / 2;
	const cy = y1 + bh / 2 - bh * 0.06; // shift slightly upward to frame hair cleanly
	const side = Math.min(Math.max(bw, bh) * (1 + AVATAR_PADDING_RATIO * 2), imgW, imgH);
	const half = side / 2;

	let left = Math.round(cx - half);
	let top = Math.round(cy - half);
	left = Math.max(0, Math.min(left, Math.max(0, Math.floor(imgW - side))));
	top = Math.max(0, Math.min(top, Math.max(0, Math.floor(imgH - side))));
	const width = Math.max(1, Math.min(Math.round(side), imgW - left));
	const height = Math.max(1, Math.min(Math.round(side), imgH - top));

	return sharp(srcImagePath, { failOn: 'none' })
		.rotate()
		.extract({ left, top, width, height })
		.resize(size, size, { fit: 'cover' })
		.webp({ quality: 82, effort: 4 })
		.toBuffer();
}

async function fileExists(filePath) {
	try {
		const st = await fs.stat(filePath);
		return st.size > 0;
	} catch {
		return false;
	}
}

/**
 * Execute the full incremental face pipeline (detection + clustering + avatars + faces.json).
 * Reused both by `pnpm run prepare:faces` and the local curation tool `pnpm run curate:faces`.
 */
export async function runFacePipeline({ overrides: overridesArg = null, includeDraftData = false, quiet = false } = {}) {
	const startTime = Date.now();
	const log = (...args) => {
		if (!quiet) console.log(...args);
	};

	const gallery = await readJsonSafe(GALLERY_MANIFEST_PATH, null);
	if (!gallery || !Array.isArray(gallery.photos) || gallery.photos.length === 0) {
		log(`No photos found in ${GALLERY_MANIFEST_PATH}. Run "pnpm run prepare:photos" first.`);
		return null;
	}

	await fs.mkdir(CACHE_DIR, { recursive: true });
	await fs.mkdir(FACES_PUBLIC_DIR, { recursive: true });

	const existingCache = await readJsonSafe(EMBEDDINGS_CACHE_PATH, null);
	const cacheValid =
		existingCache &&
		existingCache.version === CACHE_VERSION &&
		existingCache.packName === PACK_NAME &&
		existingCache.scoreThreshold === SCORE_THRESHOLD &&
		existingCache.minFacePx === MIN_FACE_PX &&
		typeof existingCache.photos === 'object';

	const cachedPhotos = cacheValid ? existingCache.photos : {};
	const photoEntries = [];
	const toProcess = [];

	for (let order = 0; order < gallery.photos.length; order++) {
		const photo = gallery.photos[order];
		const fullPath = path.join(ROOT, 'public', photo.fullSrc.replace(/^\/+/, ''));
		let stat;
		try {
			stat = await fs.stat(fullPath);
		} catch {
			continue;
		}

		const cached = cachedPhotos[photo.id];
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			photoEntries.push({ photo, order, fullPath, faces: cached.faces });
		} else {
			toProcess.push({ photo, order, fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
		}
	}

	log(
		`Face indexing (${PACK_NAME}): ${toProcess.length} to analyze, ${photoEntries.length} cached (total ${gallery.photos.length} photos).`
	);

	if (toProcess.length > 0) {
		const engine = await createFaceEngine({
			cacheDir: CACHE_DIR,
			packName: PACK_NAME,
			scoreThreshold: SCORE_THRESHOLD,
			minFacePx: MIN_FACE_PX,
		});

		try {
			let processed = 0;
			let detectedTotal = 0;

			for (const item of toProcess) {
				try {
					const { faces } = await engine.extractFacesFromImage(item.fullPath);
					cachedPhotos[item.photo.id] = {
						mtimeMs: item.mtimeMs,
						size: item.size,
						faces,
					};
					photoEntries.push({ photo: item.photo, order: item.order, fullPath: item.fullPath, faces });
					detectedTotal += faces.length;
				} catch (err) {
					console.warn(`  Warning: failed to process ${item.photo.filename}: ${err.message}`);
				}

				processed++;
				if (processed % 50 === 0 || processed === toProcess.length) {
					const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
					log(
						`  Analyzed ${processed}/${toProcess.length} photos (${detectedTotal} faces found, ${elapsed}s)...`
					);
					await fs.writeFile(
						EMBEDDINGS_CACHE_PATH,
						JSON.stringify({
							version: CACHE_VERSION,
							packName: PACK_NAME,
							scoreThreshold: SCORE_THRESHOLD,
							minFacePx: MIN_FACE_PX,
							photos: cachedPhotos,
						}),
						'utf8'
					);
				}
			}
		} finally {
			await engine.dispose();
		}
	}

	// Enrich cached faces missing sharpness metrics (one-time fast pass, no ONNX re-run)
	const missingSharpness = photoEntries.filter(
		(entry) => entry.faces.length > 0 && entry.faces.some((f) => !Number.isFinite(f.sharpness))
	);
	if (missingSharpness.length > 0) {
		const sharpStart = Date.now();
		log(`Computing face sharpness for ${missingSharpness.length} cached photos...`);
		const CONCURRENCY = 8;
		let nextIdx = 0;
		const workers = Array.from({ length: Math.min(CONCURRENCY, missingSharpness.length) }, async () => {
			while (true) {
				const idx = nextIdx++;
				if (idx >= missingSharpness.length) break;
				const entry = missingSharpness[idx];
				try {
					const scores = await computeFaceSharpnessBatchFromFile(
						entry.fullPath,
						entry.faces.map((f) => f.bbox)
					);
					entry.faces.forEach((f, fi) => {
						f.sharpness = scores[fi] ?? 0;
					});
					if (cachedPhotos[entry.photo.id]) {
						cachedPhotos[entry.photo.id].faces = entry.faces;
					}
				} catch {
					// Leave sharpness unset if image unreadable
				}
			}
		});
		await Promise.all(workers);
		await fs.writeFile(
			EMBEDDINGS_CACHE_PATH,
			JSON.stringify({
				version: CACHE_VERSION,
				packName: PACK_NAME,
				scoreThreshold: SCORE_THRESHOLD,
				minFacePx: MIN_FACE_PX,
				photos: cachedPhotos,
			}),
			'utf8'
		);
		log(`Sharpness enriched in ${((Date.now() - sharpStart) / 1000).toFixed(1)}s.`);
	}

	// Enrich cached faces missing 5-point landmarks (SCRFD detector only, preserves all faceKeys & embeddings)
	const missingLandmarks = photoEntries.filter(
		(entry) => entry.faces.length > 0 && entry.faces.some((f) => !Array.isArray(f.landmarks))
	);
	if (missingLandmarks.length > 0) {
		const lmStart = Date.now();
		log(`Enriching 5-point facial landmarks for ${missingLandmarks.length} cached photos (SCRFD only)...`);
		const detector = await createFaceDetectorOnly({
			cacheDir: CACHE_DIR,
			packName: PACK_NAME,
			scoreThreshold: SCORE_THRESHOLD,
			minFacePx: MIN_FACE_PX,
		});
		try {
			let done = 0;
			for (const entry of missingLandmarks) {
				try {
					const { faces: detected } = await detector.detectInImage(entry.fullPath);
					for (const cachedFace of entry.faces) {
						if (Array.isArray(cachedFace.landmarks)) continue;
						let bestMatch = null;
						let bestIoU = 0.5;
						for (const det of detected) {
							const iou = computeIoU(cachedFace.bbox, det.bbox);
							if (iou > bestIoU) {
								bestIoU = iou;
								bestMatch = det;
							}
						}
						cachedFace.landmarks = bestMatch
							? bestMatch.landmarks.map(([x, y]) => [Math.round(x), Math.round(y)])
							: [];
					}
					if (cachedPhotos[entry.photo.id]) {
						cachedPhotos[entry.photo.id].faces = entry.faces;
					}
				} catch {
					// Leave landmarks empty if unreadable
				}
				done++;
				if (done % 100 === 0 || done === missingLandmarks.length) {
					log(`  Landmarks enriched: ${done}/${missingLandmarks.length} (${((Date.now() - lmStart) / 1000).toFixed(1)}s)...`);
					await fs.writeFile(
						EMBEDDINGS_CACHE_PATH,
						JSON.stringify({
							version: CACHE_VERSION,
							packName: PACK_NAME,
							scoreThreshold: SCORE_THRESHOLD,
							minFacePx: MIN_FACE_PX,
							photos: cachedPhotos,
						}),
						'utf8'
					);
				}
			}
		} finally {
			await detector.dispose();
		}
	}

	// Flatten all face detections in deterministic photo order with stable faceKey
	photoEntries.sort((a, b) => a.order - b.order);
	const photoOrderMap = new Map(gallery.photos.map((p, i) => [p.id, i]));
	const photoById = new Map(gallery.photos.map((p) => [p.id, p]));
	const allFaces = [];
	const faceByKey = new Map();

	for (const entry of photoEntries) {
		entry.faces.forEach((face, faceIndex) => {
			const faceKey = `${entry.photo.id}#${faceIndex}`;
			const record = {
				faceKey,
				faceIndex,
				photoId: entry.photo.id,
				photoOrder: entry.order,
				fullPath: entry.fullPath,
				gridSrc: entry.photo.gridSrc,
				fullSrc: entry.photo.fullSrc,
				imgWidth: entry.photo.width,
				imgHeight: entry.photo.height,
				bbox: face.bbox,
				landmarks: Array.isArray(face.landmarks) && face.landmarks.length === 5 ? face.landmarks : null,
				score: face.score,
				frontality: face.frontality,
				sharpness: Number.isFinite(face.sharpness) ? face.sharpness : null,
				embedding: face.embedding,
			};
			allFaces.push(record);
			faceByKey.set(faceKey, record);
		});
	}

	const overrides = normalizeOverrides(overridesArg ?? (await readJsonSafe(OVERRIDES_PATH, null)));
	const clusterStart = Date.now();
	const { visible, hidden, blurred } = clusterFaces(allFaces, {
		threshold: CLUSTER_THRESHOLD,
		minPhotos: MIN_PHOTOS,
		overrides,
	});
	const clusterMs = Date.now() - clusterStart;

	log(
		`Clustered ${allFaces.length - blurred.length} sharp faces (${blurred.length} blurred discarded) into ${visible.length} visible + ${hidden.length} hidden people in ${clusterMs}ms.`
	);

	// Incremental avatar generation (skip unchanged avatars for instant curation feedback)
	const prevAvatarIndex = await readJsonSafe(AVATAR_CACHE_PATH, {});
	const nextAvatarIndex = {};
	const generatedFiles = new Set();
	const peopleManifest = [];
	let regeneratedCount = 0;

	for (const cluster of visible) {
		const avatarFilename = `${cluster.id}.webp`;
		const avatarOut = path.join(FACES_PUBLIC_DIR, avatarFilename);
		const sig = `${cluster.bestFace.faceKey}:${cluster.bestFace.bbox.join(',')}`;

		const upToDate = prevAvatarIndex[avatarFilename] === sig && (await fileExists(avatarOut));
		if (!upToDate) {
			const buf = await generateAvatarBuffer(cluster.bestFace.fullPath, cluster.bestFace.bbox, AVATAR_SIZE);
			if (!buf) continue;
			await fs.writeFile(avatarOut, buf);
			regeneratedCount++;
		}

		nextAvatarIndex[avatarFilename] = sig;
		generatedFiles.add(avatarFilename);

		const sortedPhotoIds = [...cluster.photoIds].sort(
			(a, b) => (photoOrderMap.get(a) ?? 0) - (photoOrderMap.get(b) ?? 0)
		);

		const record = {
			id: cluster.id,
			avatarSrc: `/photos/faces/${avatarFilename}`,
			count: sortedPhotoIds.length,
			photoIds: sortedPhotoIds,
		};
		if (cluster.name) {
			record.name = cluster.name;
		}
		peopleManifest.push(record);
	}

	// Clean up stale avatars from previous runs
	try {
		const existingFiles = await fs.readdir(FACES_PUBLIC_DIR);
		for (const file of existingFiles) {
			if (file.endsWith('.webp') && !generatedFiles.has(file)) {
				await fs.unlink(path.join(FACES_PUBLIC_DIR, file));
			}
		}
	} catch {
		// Ignore cleanup errors
	}

	await fs.writeFile(AVATAR_CACHE_PATH, JSON.stringify(nextAvatarIndex), 'utf8');

	const output = {
		generatedAt: new Date().toISOString(),
		modelPack: PACK_NAME,
		threshold: CLUSTER_THRESHOLD,
		minPhotos: MIN_PHOTOS,
		totalFacesDetected: allFaces.length,
		people: peopleManifest,
	};

	await fs.writeFile(FACES_MANIFEST_PATH, JSON.stringify(output), 'utf8');
	const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
	log(
		`Done in ${totalSec}s -> ${FACES_MANIFEST_PATH} (${peopleManifest.length} people, ${regeneratedCount} avatars updated).`
	);

	if (!includeDraftData) {
		return output;
	}

	const suggestions = findMergeSuggestions(visible, {
		minSim: 0.28,
		maxSuggestions: 100,
		notSame: overrides.notSame,
	});

	const serializeClusterForCuration = (cluster, isHidden) => ({
		id: cluster.id,
		anchorKey: cluster.anchorKey,
		coverFaceKey: cluster.bestFace.faceKey,
		avatarUrl: isHidden
			? `/api/face-crop?faceKey=${encodeURIComponent(cluster.bestFace.faceKey)}`
			: `/photos/faces/${cluster.id}.webp?v=${encodeURIComponent(cluster.bestFace.faceKey)}`,
		count: cluster.count,
		name: cluster.name || '',
		isHidden,
		faces: cluster.faces.map((f) => {
			const photo = photoById.get(f.photoId);
			return {
				faceKey: f.faceKey,
				photoId: f.photoId,
				filename: photo?.filename ?? f.photoId,
				scene: photo?.scene ?? '',
				gridSrc: f.gridSrc,
				imgWidth: f.imgWidth,
				imgHeight: f.imgHeight,
				bbox: f.bbox,
				landmarks: f.landmarks || null,
				score: f.score,
				isCover: f.faceKey === cluster.bestFace.faceKey,
			};
		}),
	});

	const categorizedBlurred = categorizeBlurredFaces(blurred, visible, { minSim: 0.30 })
		.map((f) => {
			const photo = photoById.get(f.photoId);
			return {
				faceKey: f.faceKey,
				photoId: f.photoId,
				filename: photo?.filename ?? f.photoId,
				scene: photo?.scene ?? '',
				gridSrc: f.gridSrc,
				imgWidth: f.imgWidth,
				imgHeight: f.imgHeight,
				bbox: f.bbox,
				landmarks: f.landmarks || null,
				sharpness: f.sharpness,
				relativeSharpness: f.relativeSharpness,
				blurPercent: Math.round((1 - (f.relativeSharpness ?? 1)) * 100),
				blurReason: f.blurReason,
				suggestedPerson: f.suggestedPerson,
			};
		})
		.sort((a, b) => (b.relativeSharpness ?? 0) - (a.relativeSharpness ?? 0) || (b.sharpness ?? 0) - (a.sharpness ?? 0));

	return {
		output,
		overrides,
		faceByKey,
		visible: visible.map((c) => serializeClusterForCuration(c, false)),
		hidden: hidden.map((c) => serializeClusterForCuration(c, true)),
		blurred: categorizedBlurred,
		filters: overrides.filters,
		suggestions,
		stats: {
			modelPack: PACK_NAME,
			threshold: CLUSTER_THRESHOLD,
			minPhotos: MIN_PHOTOS,
			totalPhotos: gallery.photos.length,
			totalFacesDetected: allFaces.length,
			blurredFacesCount: categorizedBlurred.length,
			visiblePeople: visible.length,
			hiddenPeople: hidden.length,
			suggestionsCount: suggestions.length,
		},
	};
}

// Run as CLI when executed directly
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	runFacePipeline().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
