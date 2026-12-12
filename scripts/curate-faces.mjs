import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {
	OVERRIDES_PATH,
	ROOT,
	generateAvatarBuffer,
	readJsonSafe,
	runFacePipeline,
} from './prepare-faces.mjs';
import { normalizeOverrides } from './lib/face-clustering.mjs';

const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.CURATE_PORT || '4322', 10);
const UI_HTML_PATH = path.join(ROOT, 'scripts', 'curate-ui.html');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_UNDO = 25;

const MIME_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.webp': 'image/webp',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.json': 'application/json; charset=utf-8',
};

let currentDraft = null;
let currentOverrides = null;
const undoStack = [];
const cropCache = new Map();

function cloneOverrides(ov) {
	return JSON.parse(JSON.stringify(ov));
}

function sendJson(res, statusCode, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(statusCode, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
	});
	res.end(body);
}

async function readJsonBody(req) {
	const chunks = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	return raw ? JSON.parse(raw) : {};
}

function buildPublicState() {
	return {
		stats: currentDraft.stats,
		filters: currentDraft.filters,
		people: currentDraft.visible,
		hiddenPeople: currentDraft.hidden,
		blurredFaces: currentDraft.blurred,
		suggestions: currentDraft.suggestions,
		canUndo: undoStack.length > 0,
		undoCount: undoStack.length,
	};
}

async function persistAndRebuild(nextOverrides, { pushUndo = true } = {}) {
	if (pushUndo && currentOverrides) {
		undoStack.push(cloneOverrides(currentOverrides));
		if (undoStack.length > MAX_UNDO) {
			undoStack.shift();
		}
	}

	const normalized = normalizeOverrides(nextOverrides);
	await fs.mkdir(path.dirname(OVERRIDES_PATH), { recursive: true });
	await fs.writeFile(OVERRIDES_PATH, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');

	currentOverrides = normalized;
	currentDraft = await runFacePipeline({
		overrides: currentOverrides,
		includeDraftData: true,
		quiet: true,
	});
	return buildPublicState();
}

function findClusterByAnchor(anchorKey) {
	return (
		currentDraft.visible.find((c) => c.anchorKey === anchorKey) ||
		currentDraft.hidden.find((c) => c.anchorKey === anchorKey) ||
		null
	);
}

async function handleApi(req, res, url) {
	const pathname = url.pathname;

	if (req.method === 'GET' && pathname === '/api/state') {
		return sendJson(res, 200, buildPublicState());
	}

	if (req.method === 'GET' && pathname === '/api/face-crop') {
		const faceKey = url.searchParams.get('faceKey') || '';
		const face = currentDraft.faceByKey.get(faceKey);
		if (!face) {
			res.writeHead(404);
			return res.end('Face not found');
		}
		let buf = cropCache.get(faceKey);
		if (!buf) {
			buf = await generateAvatarBuffer(face.fullPath, face.bbox, 160);
			if (!buf) {
				res.writeHead(500);
				return res.end('Failed to crop face');
			}
			cropCache.set(faceKey, buf);
		}
		res.writeHead(200, {
			'Content-Type': 'image/webp',
			'Cache-Control': 'public, max-age=3600',
		});
		return res.end(buf);
	}

	if (req.method !== 'POST') {
		return sendJson(res, 405, { error: 'Method not allowed' });
	}

	const body = await readJsonBody(req);

	if (pathname === '/api/undo') {
		if (undoStack.length === 0) {
			return sendJson(res, 400, { error: 'Nothing to undo' });
		}
		const prev = undoStack.pop();
		const state = await persistAndRebuild(prev, { pushUndo: false });
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/merge') {
		const anchorKeys = Array.isArray(body.anchorKeys)
			? Array.from(new Set(body.anchorKeys.filter((k) => typeof k === 'string' && k)))
			: [];
		if (anchorKeys.length < 2) {
			return sendJson(res, 400, { error: 'Provide at least 2 anchorKeys to merge' });
		}

		const next = cloneOverrides(currentOverrides);
		// Remove any conflicting notSame pairs between members of the merged clusters
		const mergedFaceKeys = new Set();
		for (const ak of anchorKeys) {
			const c = findClusterByAnchor(ak);
			if (c) {
				for (const f of c.faces) mergedFaceKeys.add(f.faceKey);
			}
		}
		next.notSame = next.notSame.filter(([a, b]) => !(mergedFaceKeys.has(a) && mergedFaceKeys.has(b)));
		next.merges.push(anchorKeys);
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/not-same') {
		const { anchorA, anchorB } = body;
		if (!anchorA || !anchorB || anchorA === anchorB) {
			return sendJson(res, 400, { error: 'Provide distinct anchorA and anchorB' });
		}
		const next = cloneOverrides(currentOverrides);
		next.notSame.push([anchorA, anchorB]);
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/hide') {
		const anchorKeys = Array.isArray(body.anchorKeys) ? body.anchorKeys : body.anchorKey ? [body.anchorKey] : [];
		if (anchorKeys.length === 0) {
			return sendJson(res, 400, { error: 'Provide anchorKey(s) to hide' });
		}
		const next = cloneOverrides(currentOverrides);
		const hiddenSet = new Set(next.hidden);
		for (const ak of anchorKeys) {
			if (typeof ak === 'string' && ak) hiddenSet.add(ak);
		}
		next.hidden = Array.from(hiddenSet);
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/unhide') {
		const anchorKeys = Array.isArray(body.anchorKeys) ? body.anchorKeys : body.anchorKey ? [body.anchorKey] : [];
		if (anchorKeys.length === 0) {
			return sendJson(res, 400, { error: 'Provide anchorKey(s) to unhide' });
		}
		const next = cloneOverrides(currentOverrides);
		const keysToRemove = new Set();
		for (const ak of anchorKeys) {
			keysToRemove.add(ak);
			const cluster = findClusterByAnchor(ak);
			if (cluster) {
				for (const f of cluster.faces) keysToRemove.add(f.faceKey);
			}
		}
		next.hidden = next.hidden.filter((k) => !keysToRemove.has(k));
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/cover') {
		const { anchorKey, coverFaceKey } = body;
		if (!anchorKey || !coverFaceKey) {
			return sendJson(res, 400, { error: 'Provide anchorKey and coverFaceKey' });
		}
		const next = cloneOverrides(currentOverrides);
		const cluster = findClusterByAnchor(anchorKey);
		if (cluster) {
			// Clear any previous cover entries pointing to faces in this cluster
			for (const f of cluster.faces) {
				delete next.covers[f.faceKey];
			}
		}
		next.covers[anchorKey] = coverFaceKey;
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/move-face') {
		const { faceKey, targetAnchorKey } = body;
		if (!faceKey || typeof faceKey !== 'string') {
			return sendJson(res, 400, { error: 'Provide faceKey' });
		}
		const next = cloneOverrides(currentOverrides);
		// Remove from unassign if previously unassigned
		next.unassign = next.unassign.filter((k) => k !== faceKey);

		if (targetAnchorKey) {
			next.moves[faceKey] = targetAnchorKey;
		} else {
			// Unassign (remove face from this person without deleting the photo from gallery)
			delete next.moves[faceKey];
			next.unassign.push(faceKey);
		}
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/filters') {
		const next = cloneOverrides(currentOverrides);
		if (Number.isFinite(body.minSharpness) && body.minSharpness >= 0) {
			next.filters.minSharpness = Number(body.minSharpness);
		}
		if (Number.isFinite(body.minRelSharpness) && body.minRelSharpness >= 0 && body.minRelSharpness <= 1) {
			next.filters.minRelSharpness = Number(body.minRelSharpness);
		}
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/keep-blurred') {
		const { faceKey, targetAnchorKey } = body;
		if (!faceKey || typeof faceKey !== 'string') {
			return sendJson(res, 400, { error: 'Provide faceKey' });
		}
		const next = cloneOverrides(currentOverrides);
		next.unassign = next.unassign.filter((k) => k !== faceKey);
		if (!next.keepBlurred.includes(faceKey)) {
			next.keepBlurred.push(faceKey);
		}
		if (targetAnchorKey && typeof targetAnchorKey === 'string') {
			next.moves[faceKey] = targetAnchorKey;
		}
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/keep-blurred-batch') {
		const items = Array.isArray(body.items) ? body.items : [];
		const valid = items.filter(
			(it) => it && typeof it.faceKey === 'string' && it.faceKey && typeof it.targetAnchorKey === 'string' && it.targetAnchorKey
		);
		if (valid.length === 0) {
			return sendJson(res, 400, { error: 'Provide at least 1 valid { faceKey, targetAnchorKey } item' });
		}
		const next = cloneOverrides(currentOverrides);
		const keepSet = new Set(next.keepBlurred);
		const faceKeysToRestore = new Set(valid.map((it) => it.faceKey));
		next.unassign = next.unassign.filter((k) => !faceKeysToRestore.has(k));
		for (const { faceKey, targetAnchorKey } of valid) {
			keepSet.add(faceKey);
			next.moves[faceKey] = targetAnchorKey;
		}
		next.keepBlurred = Array.from(keepSet);
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/commit-blurred-triage') {
		const applyItems = Array.isArray(body.apply)
			? body.apply.filter(
					(it) => it && typeof it.faceKey === 'string' && it.faceKey && typeof it.targetAnchorKey === 'string' && it.targetAnchorKey
				)
			: [];
		const discardKeys = Array.isArray(body.discard)
			? body.discard.filter((k) => typeof k === 'string' && k)
			: [];

		if (applyItems.length === 0 && discardKeys.length === 0) {
			return sendJson(res, 400, { error: 'Provide at least one apply or discard action' });
		}

		const next = cloneOverrides(currentOverrides);
		const keepSet = new Set(next.keepBlurred);
		const unassignSet = new Set(next.unassign);

		for (const { faceKey, targetAnchorKey } of applyItems) {
			unassignSet.delete(faceKey);
			keepSet.add(faceKey);
			next.moves[faceKey] = targetAnchorKey;
		}

		for (const fk of discardKeys) {
			keepSet.delete(fk);
			delete next.moves[fk];
			unassignSet.add(fk);
		}

		next.keepBlurred = Array.from(keepSet);
		next.unassign = Array.from(unassignSet);

		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/discard-blurred') {
		const faceKeys = Array.isArray(body.faceKeys)
			? body.faceKeys.filter((k) => typeof k === 'string' && k)
			: typeof body.faceKey === 'string' && body.faceKey
				? [body.faceKey]
				: [];
		if (faceKeys.length === 0) {
			return sendJson(res, 400, { error: 'Provide faceKey or faceKeys to discard' });
		}
		const next = cloneOverrides(currentOverrides);
		const discardSet = new Set(faceKeys);
		const unassignSet = new Set(next.unassign);
		for (const fk of discardSet) {
			unassignSet.add(fk);
			delete next.moves[fk];
		}
		next.unassign = Array.from(unassignSet);
		next.keepBlurred = next.keepBlurred.filter((k) => !discardSet.has(k));
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/rename-batch') {
		const items = Array.isArray(body.items)
			? body.items.filter((it) => it && typeof it.anchorKey === 'string' && it.anchorKey)
			: [];
		if (items.length === 0) {
			return sendJson(res, 400, { error: 'Provide at least 1 { anchorKey, name } item' });
		}
		const next = cloneOverrides(currentOverrides);
		for (const { anchorKey, name } of items) {
			const cluster = findClusterByAnchor(anchorKey);
			if (cluster) {
				for (const f of cluster.faces) {
					delete next.names[f.faceKey];
				}
			}
			const trimmed = typeof name === 'string' ? name.trim() : '';
			if (trimmed) {
				next.names[anchorKey] = trimmed;
			}
		}
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	if (pathname === '/api/rename') {
		const { anchorKey, name } = body;
		if (!anchorKey || typeof anchorKey !== 'string') {
			return sendJson(res, 400, { error: 'Provide anchorKey' });
		}
		const next = cloneOverrides(currentOverrides);
		const cluster = findClusterByAnchor(anchorKey);
		if (cluster) {
			for (const f of cluster.faces) {
				delete next.names[f.faceKey];
			}
		}
		const trimmed = typeof name === 'string' ? name.trim() : '';
		if (trimmed) {
			next.names[anchorKey] = trimmed;
		}
		const state = await persistAndRebuild(next);
		return sendJson(res, 200, state);
	}

	return sendJson(res, 404, { error: 'Unknown API endpoint' });
}

async function handleStaticPhoto(req, res, pathname) {
	const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
	const abs = path.resolve(PUBLIC_DIR, rel);
	if (!abs.startsWith(PUBLIC_DIR + path.sep)) {
		res.writeHead(403);
		return res.end('Forbidden');
	}
	try {
		const data = await fs.readFile(abs);
		const ext = path.extname(abs).toLowerCase();
		res.writeHead(200, {
			'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
			'Cache-Control': 'no-cache',
		});
		res.end(data);
	} catch {
		res.writeHead(404);
		res.end('Not found');
	}
}

async function main() {
	console.log('Loading cached face embeddings and overrides...');
	currentOverrides = normalizeOverrides(await readJsonSafe(OVERRIDES_PATH, null));
	currentDraft = await runFacePipeline({
		overrides: currentOverrides,
		includeDraftData: true,
		quiet: false,
	});

	if (!currentDraft) {
		console.error('Could not initialize face curation state. Run "pnpm run prepare:photos" first.');
		process.exit(1);
	}

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
			const pathname = url.pathname;

			if (pathname === '/' || pathname === '/index.html') {
				const html = await fs.readFile(UI_HTML_PATH, 'utf8');
				res.writeHead(200, {
					'Content-Type': 'text/html; charset=utf-8',
					'Cache-Control': 'no-store',
				});
				return res.end(html);
			}

			if (pathname.startsWith('/api/')) {
				return await handleApi(req, res, url);
			}

			if (pathname.startsWith('/photos/')) {
				return await handleStaticPhoto(req, res, pathname);
			}

			res.writeHead(404);
			res.end('Not found');
		} catch (err) {
			console.error(err);
			sendJson(res, 500, { error: err?.message || 'Internal error' });
		}
	});

	server.listen(PORT, HOST, () => {
		console.log('');
		console.log(`Face Curation Studio running locally at: http://${HOST}:${PORT}`);
		console.log(`Overrides saved automatically to:       ${OVERRIDES_PATH}`);
		console.log('Press Ctrl+C to stop. (This tool is strictly local and never included in dist/.)');
		console.log('');
	});
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
