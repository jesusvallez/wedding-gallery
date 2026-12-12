function dotProduct(a, b) {
	let sum = 0;
	for (let i = 0; i < a.length; i++) {
		sum += a[i] * b[i];
	}
	return sum;
}

function l2NormalizeCopy(vec) {
	let sumSq = 0;
	for (let i = 0; i < vec.length; i++) {
		sumSq += vec[i] * vec[i];
	}
	const norm = Math.sqrt(sumSq) || 1;
	const out = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) {
		out[i] = vec[i] / norm;
	}
	return out;
}

function setsIntersect(setA, setB) {
	const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
	for (const item of small) {
		if (large.has(item)) return true;
	}
	return false;
}

function pairKey(a, b) {
	return a < b ? `${a}||${b}` : `${b}||${a}`;
}

export const DEFAULT_FILTERS = {
	minSharpness: 4,
	minRelSharpness: 0.15, // ~61% visual blur vs sharpest face in the same photo (quadratic variance scale)
};

export function normalizeOverrides(raw) {
	const base = {
		version: 2,
		filters: { ...DEFAULT_FILTERS },
		keepBlurred: [],
		merges: [],
		notSame: [],
		moves: {},
		unassign: [],
		covers: {},
		hidden: [],
		names: {},
	};
	if (!raw || typeof raw !== 'object') return base;
	if (raw.filters && typeof raw.filters === 'object') {
		if (Number.isFinite(raw.filters.minSharpness) && raw.filters.minSharpness >= 0) {
			base.filters.minSharpness = Number(raw.filters.minSharpness);
		}
		if (
			Number.isFinite(raw.filters.minRelSharpness) &&
			raw.filters.minRelSharpness >= 0 &&
			raw.filters.minRelSharpness <= 1
		) {
			base.filters.minRelSharpness = Number(raw.filters.minRelSharpness);
		}
	}
	if (Array.isArray(raw.keepBlurred)) base.keepBlurred = raw.keepBlurred.filter((k) => typeof k === 'string');
	if (Array.isArray(raw.merges)) base.merges = raw.merges.filter((g) => Array.isArray(g) && g.length >= 2);
	if (Array.isArray(raw.notSame)) base.notSame = raw.notSame.filter((p) => Array.isArray(p) && p.length === 2);
	if (raw.moves && typeof raw.moves === 'object') base.moves = { ...raw.moves };
	if (Array.isArray(raw.unassign)) base.unassign = raw.unassign.filter((k) => typeof k === 'string');
	if (raw.covers && typeof raw.covers === 'object') base.covers = { ...raw.covers };
	if (Array.isArray(raw.hidden)) base.hidden = raw.hidden.filter((k) => typeof k === 'string');
	if (raw.names && typeof raw.names === 'object') base.names = { ...raw.names };
	return base;
}

/**
 * Exact average-linkage hierarchical clustering over L2-normalized face embeddings
 * with:
 * - Blur / background-bokeh filtering (absolute + relative sharpness per photo)
 * - Hard cannot-link for faces in the same photo
 * - Explicit cannot-link from overrides.notSame
 * - Explicit must-link from overrides.merges
 * - Explicit face reassignments from overrides.moves & overrides.unassign
 * - Explicit cover selection, hiding, and naming via stable faceKeys
 */
export function clusterFaces(faceEntries, { threshold = 0.45, minPhotos = 2, overrides: rawOverrides = null } = {}) {
	const overrides = normalizeOverrides(rawOverrides);
	const unassignSet = new Set(overrides.unassign);
	const keepBlurredSet = new Set(overrides.keepBlurred);

	// Faces explicitly moved or chosen as covers are never dropped by the blur filter
	for (const k of Object.keys(overrides.moves)) keepBlurredSet.add(k);
	for (const k of Object.values(overrides.covers)) keepBlurredSet.add(k);

	// Compute max sharpness per photo so we can measure relative bokeh within each photo
	const maxSharpnessByPhoto = new Map();
	for (const f of faceEntries) {
		const s = Number.isFinite(f.sharpness) ? f.sharpness : null;
		if (s === null) continue;
		const prev = maxSharpnessByPhoto.get(f.photoId) ?? 0;
		if (s > prev) maxSharpnessByPhoto.set(f.photoId, s);
	}

	const { minSharpness, minRelSharpness } = overrides.filters;
	const activeEntries = [];
	const blurred = [];

	for (const f of faceEntries) {
		if (unassignSet.has(f.faceKey)) continue;

		const hasSharpness = Number.isFinite(f.sharpness);
		const maxInPhoto = maxSharpnessByPhoto.get(f.photoId) ?? 0;
		const relSharpness = hasSharpness && maxInPhoto > 0 ? f.sharpness / maxInPhoto : 1;
		const enrichedFace = {
			...f,
			sharpness: hasSharpness ? f.sharpness : null,
			relativeSharpness: Number(relSharpness.toFixed(3)),
		};

		const failsAbsolute = hasSharpness && minSharpness > 0 && f.sharpness < minSharpness;
		const failsRelative = hasSharpness && minRelSharpness > 0 && maxInPhoto > 0 && relSharpness < minRelSharpness;

		if ((failsAbsolute || failsRelative) && !keepBlurredSet.has(f.faceKey)) {
			blurred.push({
				...enrichedFace,
				blurReason: failsRelative && failsAbsolute ? 'both' : failsRelative ? 'bokeh' : 'soft',
			});
		} else {
			activeEntries.push(enrichedFace);
		}
	}

	const n = activeEntries.length;
	if (n === 0) {
		return { visible: [], hidden: [], blurred };
	}

	const dim = activeEntries[0].embedding.length;
	const embeddings = activeEntries.map((f) => new Float32Array(f.embedding));
	const idxByFaceKey = new Map(activeEntries.map((f, i) => [f.faceKey, i]));

	// Build explicit notSame pair lookup by member index
	const notSamePairs = new Set();
	for (const [kA, kB] of overrides.notSame) {
		notSamePairs.add(pairKey(kA, kB));
	}

	function hasNotSameConflict(cA, cB) {
		if (notSamePairs.size === 0) return false;
		for (const i of cA.members) {
			const kA = activeEntries[i].faceKey;
			for (const j of cB.members) {
				if (notSamePairs.has(pairKey(kA, activeEntries[j].faceKey))) {
					return true;
				}
			}
		}
		return false;
	}

	// Build candidate edges above threshold between faces from different photos
	const edges = [];
	for (let i = 0; i < n; i++) {
		const embI = embeddings[i];
		const photoI = activeEntries[i].photoId;
		const keyI = activeEntries[i].faceKey;
		for (let j = i + 1; j < n; j++) {
			if (photoI === activeEntries[j].photoId) continue;
			if (notSamePairs.size > 0 && notSamePairs.has(pairKey(keyI, activeEntries[j].faceKey))) continue;
			const sim = dotProduct(embI, embeddings[j]);
			if (sim >= threshold) {
				edges.push({ i, j, sim });
			}
		}
	}

	edges.sort((a, b) => b.sim - a.sim);

	const clusterOf = new Int32Array(n);
	const clusters = new Map();
	for (let i = 0; i < n; i++) {
		clusterOf[i] = i;
		clusters.set(i, {
			id: i,
			members: [i],
			photoIds: new Set([activeEntries[i].photoId]),
			sumVec: Float32Array.from(embeddings[i]),
			curated: false,
		});
	}

	function averageLinkageSim(cA, cB) {
		return dotProduct(cA.sumVec, cB.sumVec) / (cA.members.length * cB.members.length);
	}

	function mergeClusters(idA, idB, markCurated = false) {
		const cA = clusters.get(idA);
		const cB = clusters.get(idB);
		if (!cA || !cB || idA === idB) return false;

		const [keep, drop] = cA.members.length >= cB.members.length ? [cA, cB] : [cB, cA];
		for (const memberIdx of drop.members) {
			keep.members.push(memberIdx);
			clusterOf[memberIdx] = keep.id;
		}
		for (const pid of drop.photoIds) {
			keep.photoIds.add(pid);
		}
		for (let d = 0; d < dim; d++) {
			keep.sumVec[d] += drop.sumVec[d];
		}
		if (markCurated || drop.curated) {
			keep.curated = true;
		}
		clusters.delete(drop.id);
		return true;
	}

	// Pass 1: greedy average-linkage merge along sorted edges
	for (const edge of edges) {
		const cIdA = clusterOf[edge.i];
		const cIdB = clusterOf[edge.j];
		if (cIdA === cIdB) continue;

		const cA = clusters.get(cIdA);
		const cB = clusters.get(cIdB);
		if (!cA || !cB) continue;
		if (setsIntersect(cA.photoIds, cB.photoIds)) continue;
		if (hasNotSameConflict(cA, cB)) continue;

		if (averageLinkageSim(cA, cB) >= threshold) {
			mergeClusters(cIdA, cIdB);
		}
	}

	// Pass 2: exact agglomerative consolidation across remaining clusters
	while (true) {
		const active = Array.from(clusters.values());
		let bestSim = threshold;
		let bestPair = null;

		for (let i = 0; i < active.length; i++) {
			for (let j = i + 1; j < active.length; j++) {
				if (setsIntersect(active[i].photoIds, active[j].photoIds)) continue;
				if (hasNotSameConflict(active[i], active[j])) continue;
				const sim = averageLinkageSim(active[i], active[j]);
				if (sim >= bestSim) {
					bestSim = sim;
					bestPair = [active[i].id, active[j].id];
				}
			}
		}

		if (!bestPair) break;
		mergeClusters(bestPair[0], bestPair[1]);
	}

	// Pass 3: apply explicit face moves (reassign specific faceKey to target cluster)
	function recomputeClusterStats(cluster) {
		cluster.photoIds = new Set();
		cluster.sumVec.fill(0);
		for (const idx of cluster.members) {
			cluster.photoIds.add(activeEntries[idx].photoId);
			const emb = embeddings[idx];
			for (let d = 0; d < dim; d++) {
				cluster.sumVec[d] += emb[d];
			}
		}
	}

	for (const [movedKey, targetKey] of Object.entries(overrides.moves)) {
		const movedIdx = idxByFaceKey.get(movedKey);
		const targetIdx = idxByFaceKey.get(targetKey);
		if (movedIdx === undefined || targetIdx === undefined) continue;

		const srcId = clusterOf[movedIdx];
		const dstId = clusterOf[targetIdx];
		if (srcId === dstId) continue;

		const srcCluster = clusters.get(srcId);
		const dstCluster = clusters.get(dstId);
		if (!srcCluster || !dstCluster) continue;

		srcCluster.members = srcCluster.members.filter((m) => m !== movedIdx);
		if (srcCluster.members.length === 0) {
			clusters.delete(srcId);
		} else {
			recomputeClusterStats(srcCluster);
		}

		dstCluster.members.push(movedIdx);
		dstCluster.curated = true;
		clusterOf[movedIdx] = dstId;
		recomputeClusterStats(dstCluster);
	}

	// Pass 4: apply explicit manual merges (must-link) AFTER individual face moves
	for (const group of overrides.merges) {
		const presentIndices = group.map((k) => idxByFaceKey.get(k)).filter((idx) => idx !== undefined);
		if (presentIndices.length < 2) continue;
		const rootMember = presentIndices[0];
		for (let i = 1; i < presentIndices.length; i++) {
			const cA = clusterOf[rootMember];
			const cB = clusterOf[presentIndices[i]];
			if (cA !== cB) {
				mergeClusters(cA, cB, true);
			}
		}
	}

	const hiddenSet = new Set(overrides.hidden);
	const coverKeys = overrides.covers;
	const nameKeys = overrides.names;

	// Build enriched cluster records
	const enriched = [];
	for (const c of clusters.values()) {
		if (c.members.length === 0) continue;

		const memberFaces = c.members.map((idx) => activeEntries[idx]);
		const memberKeySet = new Set(memberFaces.map((f) => f.faceKey));

		let isHidden = false;
		let customName;
		let explicitCoverKey;
		let stableAnchor;

		for (const f of memberFaces) {
			if (hiddenSet.has(f.faceKey)) {
				isHidden = true;
				if (!stableAnchor) stableAnchor = f.faceKey;
			}
			if (!customName && typeof nameKeys[f.faceKey] === 'string' && nameKeys[f.faceKey].trim()) {
				customName = nameKeys[f.faceKey].trim();
				if (!stableAnchor) stableAnchor = f.faceKey;
			}
			if (!explicitCoverKey && typeof coverKeys[f.faceKey] === 'string') {
				explicitCoverKey = coverKeys[f.faceKey];
				if (!stableAnchor) stableAnchor = f.faceKey;
			}
		}

		const hasOverride = c.curated || isHidden || Boolean(customName) || Boolean(explicitCoverKey);
		if (!hasOverride && c.photoIds.size < minPhotos) continue;

		const centroid = l2NormalizeCopy(c.sumVec);
		let bestFace = memberFaces[0];
		let bestRank = -Infinity;

		for (const idx of c.members) {
			const f = activeEntries[idx];
			const cosToCentroid = dotProduct(embeddings[idx], centroid);
			const fw = f.bbox[2] - f.bbox[0];
			const fh = f.bbox[3] - f.bbox[1];
			const sizeScore = Math.min(1, Math.min(fw, fh) / 180);
			const rank = cosToCentroid * 0.45 + f.score * 0.25 + (f.frontality ?? 0.5) * 0.15 + sizeScore * 0.15;
			if (rank > bestRank) {
				bestRank = rank;
				bestFace = f;
			}
		}

		let coverFace = bestFace;
		if (explicitCoverKey && memberKeySet.has(explicitCoverKey)) {
			const found = memberFaces.find((f) => f.faceKey === explicitCoverKey);
			if (found) coverFace = found;
		}

		const anchorKey = stableAnchor || bestFace.faceKey;
		const photoIds = Array.from(c.photoIds);
		const minPhotoOrder = Math.min(...memberFaces.map((f) => f.photoOrder));

		// Sort member faces by gallery photo order for predictable UI inspection
		memberFaces.sort((a, b) => a.photoOrder - b.photoOrder || a.faceIndex - b.faceIndex);

		enriched.push({
			anchorKey,
			centroid,
			faces: memberFaces,
			photoIds,
			count: photoIds.length,
			minPhotoOrder,
			bestFace: coverFace,
			isHidden,
			name: customName,
		});
	}

	const sortClusters = (a, b) => {
		if (b.count !== a.count) return b.count - a.count;
		return a.minPhotoOrder - b.minPhotoOrder;
	};

	const visible = enriched
		.filter((c) => !c.isHidden)
		.sort(sortClusters)
		.map((c, idx) => ({ id: `p-${idx + 1}`, ...c }));

	const hidden = enriched
		.filter((c) => c.isHidden)
		.sort(sortClusters)
		.map((c, idx) => ({ id: `h-${idx + 1}`, ...c }));

	return { visible, hidden, blurred };
}

/**
 * Match discarded blurred faces against visible person centroids so the curation UI
 * can display them categorized by likely person (or "unmatched") for 1-click assignment.
 */
export function categorizeBlurredFaces(blurredFaces, visibleClusters, { minSim = 0.30 } = {}) {
	return blurredFaces.map((face) => {
		const emb = new Float32Array(face.embedding);
		let bestCluster = null;
		let bestSim = minSim;

		for (const cluster of visibleClusters) {
			const sim = dotProduct(emb, cluster.centroid);
			if (sim >= bestSim) {
				bestSim = sim;
				bestCluster = cluster;
			}
		}

		return {
			...face,
			suggestedPerson: bestCluster
				? {
						id: bestCluster.id,
						anchorKey: bestCluster.anchorKey,
						name: bestCluster.name || '',
						similarity: Number(bestSim.toFixed(4)),
					}
				: null,
		};
	});
}

/**
 * Find likely duplicate person pairs among visible clusters based on centroid cosine similarity.
 */
export function findMergeSuggestions(visibleClusters, { minSim = 0.28, maxSuggestions = 80, notSame = [] } = {}) {
	const blocked = new Set(notSame.map(([a, b]) => pairKey(a, b)));
	const clusterKeySets = visibleClusters.map((c) => new Set(c.faces.map((f) => f.faceKey)));
	const clusterPhotoSets = visibleClusters.map((c) => new Set(c.photoIds));

	function isBlocked(idxA, idxB) {
		if (blocked.size === 0) return false;
		for (const kA of clusterKeySets[idxA]) {
			for (const kB of clusterKeySets[idxB]) {
				if (blocked.has(pairKey(kA, kB))) return true;
			}
		}
		return false;
	}

	const suggestions = [];
	for (let i = 0; i < visibleClusters.length; i++) {
		const cA = visibleClusters[i];
		for (let j = i + 1; j < visibleClusters.length; j++) {
			const cB = visibleClusters[j];
			const sim = dotProduct(cA.centroid, cB.centroid);
			if (sim < minSim) continue;
			if (isBlocked(i, j)) continue;

			// Count shared photos (if two clusters share many photos they are likely different people who appear together)
			let sharedPhotos = 0;
			const setA = clusterPhotoSets[i];
			const setB = clusterPhotoSets[j];
			const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
			for (const pid of small) {
				if (large.has(pid)) sharedPhotos++;
			}
			// Skip pairs that appear together in 2+ photos (cannot be the same person)
			if (sharedPhotos >= 2) continue;

			suggestions.push({
				idA: cA.id,
				idB: cB.id,
				anchorA: cA.anchorKey,
				anchorB: cB.anchorKey,
				similarity: Number(sim.toFixed(4)),
				sharedPhotos,
			});
		}
	}

	suggestions.sort((a, b) => b.similarity - a.similarity);
	return suggestions.slice(0, maxSuggestions);
}
