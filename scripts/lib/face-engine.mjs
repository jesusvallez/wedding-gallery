import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { computeFaceSharpnessFromRgb } from './face-sharpness.mjs';

const DET_INPUT_SIZE = 640;
const REC_INPUT_SIZE = 112;

const MODEL_PACKS = {
	buffalo_sc: {
		url: 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_sc.zip',
		detFile: 'det_500m.onnx',
		recFile: 'w600k_mbf.onnx',
	},
	buffalo_l: {
		url: 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip',
		detFile: 'det_10g.onnx',
		recFile: 'w600k_r50.onnx',
	},
};

// Standard ArcFace 5-point reference coordinates for 112x112 aligned faces
const ARCFACE_DST = [
	[38.2946, 51.6963],
	[73.5318, 51.5014],
	[56.0252, 71.7366],
	[41.5493, 92.3655],
	[70.7299, 92.2041],
];

/**
 * Minimal pure-Node ZIP extractor for specific filenames (avoids external `unzip` dependency in slim Docker images).
 */
function extractFilesFromZip(zipBuffer, wantedBasenames) {
	const wanted = new Set(wantedBasenames);
	const extracted = new Map();

	// Locate End of Central Directory (EOCD) signature 0x06054b50 from the end of the buffer
	let eocdOffset = -1;
	const minOffset = Math.max(0, zipBuffer.length - 65557);
	for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
		if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset === -1) {
		throw new Error('Invalid ZIP archive: EOCD record not found.');
	}

	const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
	let offset = zipBuffer.readUInt32LE(eocdOffset + 16);

	for (let i = 0; i < totalEntries; i++) {
		if (zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
			throw new Error('Invalid ZIP archive: corrupt central directory header.');
		}
		const compressionMethod = zipBuffer.readUInt16LE(offset + 10);
		const compressedSize = zipBuffer.readUInt32LE(offset + 20);
		const nameLen = zipBuffer.readUInt16LE(offset + 28);
		const extraLen = zipBuffer.readUInt16LE(offset + 30);
		const commentLen = zipBuffer.readUInt16LE(offset + 32);
		const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);

		const entryName = zipBuffer.toString('utf8', offset + 46, offset + 46 + nameLen);
		const baseName = path.posix.basename(entryName);

		offset += 46 + nameLen + extraLen + commentLen;

		if (!wanted.has(baseName)) continue;

		if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
			throw new Error(`Invalid ZIP local header for ${entryName}`);
		}
		const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
		const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
		const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

		let fileData;
		if (compressionMethod === 0) {
			fileData = Buffer.from(compressedData);
		} else if (compressionMethod === 8) {
			fileData = zlib.inflateRawSync(compressedData);
		} else {
			throw new Error(`Unsupported ZIP compression method ${compressionMethod} for ${entryName}`);
		}

		extracted.set(baseName, fileData);
		if (extracted.size === wanted.size) break;
	}

	return extracted;
}

async function fileExistsNonEmpty(filePath) {
	try {
		const stat = await fs.stat(filePath);
		return stat.size > 0;
	} catch {
		return false;
	}
}

export async function ensureModels(cacheDir, packName = 'buffalo_sc') {
	const pack = MODEL_PACKS[packName];
	if (!pack) {
		throw new Error(`Unknown FACE_MODEL_PACK "${packName}". Supported: ${Object.keys(MODEL_PACKS).join(', ')}`);
	}

	const packDir = path.join(cacheDir, 'models', packName);
	const detPath = path.join(packDir, pack.detFile);
	const recPath = path.join(packDir, pack.recFile);

	const [hasDet, hasRec] = await Promise.all([fileExistsNonEmpty(detPath), fileExistsNonEmpty(recPath)]);
	if (hasDet && hasRec) {
		return { detPath, recPath, packName };
	}

	await fs.mkdir(packDir, { recursive: true });
	console.log(`Downloading InsightFace ${packName} ONNX models (${pack.url})...`);
	const response = await fetch(pack.url, { redirect: 'follow' });
	if (!response.ok) {
		throw new Error(`Failed to download ${pack.url}: HTTP ${response.status} ${response.statusText}`);
	}

	const zipBuffer = Buffer.from(await response.arrayBuffer());
	const files = extractFilesFromZip(zipBuffer, [pack.detFile, pack.recFile]);

	const detBuf = files.get(pack.detFile);
	const recBuf = files.get(pack.recFile);
	if (!detBuf || !recBuf) {
		throw new Error(`Expected ${pack.detFile} and ${pack.recFile} inside ${packName}.zip`);
	}

	await Promise.all([fs.writeFile(detPath, detBuf), fs.writeFile(recPath, recBuf)]);
	console.log(`Models cached in ${packDir}`);
	return { detPath, recPath, packName };
}

/**
 * Compute 2D similarity transform mapping srcPoints -> dstPoints:
 *   x' = a * x - b * y + tx
 *   y' = b * x + a * y + ty
 * Returns inverse parameters to sample source pixels for each (x', y') in dst.
 */
function estimateSimilarityTransformInverse(srcPoints, dstPoints) {
	const n = srcPoints.length;
	let srcMeanX = 0;
	let srcMeanY = 0;
	let dstMeanX = 0;
	let dstMeanY = 0;

	for (let i = 0; i < n; i++) {
		srcMeanX += srcPoints[i][0];
		srcMeanY += srcPoints[i][1];
		dstMeanX += dstPoints[i][0];
		dstMeanY += dstPoints[i][1];
	}
	srcMeanX /= n;
	srcMeanY /= n;
	dstMeanX /= n;
	dstMeanY /= n;

	let srcVar = 0;
	let numA = 0;
	let numB = 0;
	for (let i = 0; i < n; i++) {
		const sx = srcPoints[i][0] - srcMeanX;
		const sy = srcPoints[i][1] - srcMeanY;
		const dx = dstPoints[i][0] - dstMeanX;
		const dy = dstPoints[i][1] - dstMeanY;
		srcVar += sx * sx + sy * sy;
		numA += sx * dx + sy * dy;
		numB += sx * dy - sy * dx;
	}

	if (srcVar < 1e-8) {
		return null;
	}

	const a = numA / srcVar;
	const b = numB / srcVar;
	const tx = dstMeanX - (a * srcMeanX - b * srcMeanY);
	const ty = dstMeanY - (b * srcMeanX + a * srcMeanY);

	const det = a * a + b * b;
	if (det < 1e-8) {
		return null;
	}

	// Inverse of [a, -b; b, a] is (1/det) * [a, b; -b, a]
	const invA = a / det;
	const invB = b / det;
	return { invA, invB, tx, ty };
}

/**
 * Warp a 112x112 RGB NCHW Float32 tensor from raw RGB buffer using bilinear interpolation.
 */
function warpAlignedFaceTensor(rgbBuf, imgW, imgH, landmarks) {
	const inv = estimateSimilarityTransformInverse(landmarks, ARCFACE_DST);
	if (!inv) return null;

	const { invA, invB, tx, ty } = inv;
	const size = REC_INPUT_SIZE;
	const planeSize = size * size;
	const tensorData = new Float32Array(3 * planeSize);

	for (let dy = 0; dy < size; dy++) {
		const ry = dy - ty;
		const rowOffset = dy * size;
		for (let dx = 0; dx < size; dx++) {
			const rx = dx - tx;
			const sx = invA * rx + invB * ry;
			const sy = -invB * rx + invA * ry;

			const idx = rowOffset + dx;
			if (sx < 0 || sy < 0 || sx > imgW - 1 || sy > imgH - 1) {
				tensorData[idx] = -1;
				tensorData[planeSize + idx] = -1;
				tensorData[2 * planeSize + idx] = -1;
				continue;
			}

			const x0 = Math.floor(sx);
			const y0 = Math.floor(sy);
			const x1 = Math.min(x0 + 1, imgW - 1);
			const y1 = Math.min(y0 + 1, imgH - 1);
			const fx = sx - x0;
			const fy = sy - y0;

			const w00 = (1 - fx) * (1 - fy);
			const w10 = fx * (1 - fy);
			const w01 = (1 - fx) * fy;
			const w11 = fx * fy;

			const o00 = (y0 * imgW + x0) * 3;
			const o10 = (y0 * imgW + x1) * 3;
			const o01 = (y1 * imgW + x0) * 3;
			const o11 = (y1 * imgW + x1) * 3;

			const r = rgbBuf[o00] * w00 + rgbBuf[o10] * w10 + rgbBuf[o01] * w01 + rgbBuf[o11] * w11;
			const g = rgbBuf[o00 + 1] * w00 + rgbBuf[o10 + 1] * w10 + rgbBuf[o01 + 1] * w01 + rgbBuf[o11 + 1] * w11;
			const b = rgbBuf[o00 + 2] * w00 + rgbBuf[o10 + 2] * w10 + rgbBuf[o01 + 2] * w01 + rgbBuf[o11 + 2] * w11;

			tensorData[idx] = (r - 127.5) / 127.5;
			tensorData[planeSize + idx] = (g - 127.5) / 127.5;
			tensorData[2 * planeSize + idx] = (b - 127.5) / 127.5;
		}
	}

	return tensorData;
}

export function computeIoU(a, b) {
	const xx1 = Math.max(a[0], b[0]);
	const yy1 = Math.max(a[1], b[1]);
	const xx2 = Math.min(a[2], b[2]);
	const yy2 = Math.min(a[3], b[3]);
	const w = Math.max(0, xx2 - xx1);
	const h = Math.max(0, yy2 - yy1);
	const inter = w * h;
	if (inter <= 0) return 0;
	const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
	const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
	return inter / (areaA + areaB - inter + 1e-6);
}

function nms(detections, iouThreshold = 0.4) {
	detections.sort((a, b) => b.score - a.score);
	const kept = [];
	const suppressed = new Uint8Array(detections.length);

	for (let i = 0; i < detections.length; i++) {
		if (suppressed[i]) continue;
		const current = detections[i];
		kept.push(current);
		for (let j = i + 1; j < detections.length; j++) {
			if (suppressed[j]) continue;
			if (computeIoU(current.bbox, detections[j].bbox) > iouThreshold) {
				suppressed[j] = 1;
			}
		}
	}
	return kept;
}

function l2Normalize(vec) {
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

/**
 * Create a lightweight SCRFD-only detector (no ArcFace recognition session)
 * used both internally by createFaceEngine and for fast landmark cache enrichment.
 */
export async function createFaceDetectorOnly({ cacheDir, packName = 'buffalo_l', scoreThreshold = 0.65, minFacePx = 36 }) {
	const { detPath } = await ensureModels(cacheDir, packName);
	const detSession = await ort.InferenceSession.create(detPath, {
		executionProviders: ['cpu'],
		graphOptimizationLevel: 'all',
	});
	const detInputName = detSession.inputNames[0];

	const STRIDES = [8, 16, 32];
	const NUM_ANCHORS = 2;
	const anchorCentersByCount = new Map();
	for (const stride of STRIDES) {
		const grid = DET_INPUT_SIZE / stride;
		const count = grid * grid * NUM_ANCHORS;
		const centers = new Float32Array(count * 2);
		let ptr = 0;
		for (let y = 0; y < grid; y++) {
			for (let x = 0; x < grid; x++) {
				for (let a = 0; a < NUM_ANCHORS; a++) {
					centers[ptr++] = x * stride;
					centers[ptr++] = y * stride;
				}
			}
		}
		anchorCentersByCount.set(count, { stride, centers });
	}

	async function detectInImage(imagePath, { returnFullRgb = false } = {}) {
		const { data: fullRgb, info: fullInfo } = await sharp(imagePath, { failOn: 'none' })
			.rotate()
			.removeAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });

		const imgW = fullInfo.width;
		const imgH = fullInfo.height;
		const detScale = Math.min(DET_INPUT_SIZE / imgW, DET_INPUT_SIZE / imgH);
		const resizedW = Math.max(1, Math.round(imgW * detScale));
		const resizedH = Math.max(1, Math.round(imgH * detScale));

		const { data: detRgb } = await sharp(fullRgb, {
			raw: { width: imgW, height: imgH, channels: 3 },
		})
			.resize(resizedW, resizedH, { fit: 'fill' })
			.extend({
				top: 0,
				left: 0,
				bottom: DET_INPUT_SIZE - resizedH,
				right: DET_INPUT_SIZE - resizedW,
				background: { r: 0, g: 0, b: 0 },
			})
			.raw()
			.toBuffer({ resolveWithObject: true });

		const planeSize = DET_INPUT_SIZE * DET_INPUT_SIZE;
		const detTensorData = new Float32Array(3 * planeSize);
		for (let i = 0; i < planeSize; i++) {
			const off = i * 3;
			detTensorData[i] = (detRgb[off] - 127.5) / 128.0;
			detTensorData[planeSize + i] = (detRgb[off + 1] - 127.5) / 128.0;
			detTensorData[2 * planeSize + i] = (detRgb[off + 2] - 127.5) / 128.0;
		}

		const detTensor = new ort.Tensor('float32', detTensorData, [1, 3, DET_INPUT_SIZE, DET_INPUT_SIZE]);
		const detOutputs = await detSession.run({ [detInputName]: detTensor });

		const grouped = new Map();
		for (const outName of detSession.outputNames) {
			const t = detOutputs[outName];
			const dims = t.dims;
			const rows = dims.length === 2 ? dims[0] : dims[1];
			const cols = dims.length === 2 ? dims[1] : dims[2];
			if (!anchorCentersByCount.has(rows)) continue;
			let entry = grouped.get(rows);
			if (!entry) {
				entry = {};
				grouped.set(rows, entry);
			}
			if (cols === 1) entry.scores = t.data;
			else if (cols === 4) entry.bboxes = t.data;
			else if (cols === 10) entry.kps = t.data;
		}

		const candidates = [];
		for (const [count, entry] of grouped) {
			if (!entry.scores || !entry.bboxes || !entry.kps) continue;
			const { stride, centers } = anchorCentersByCount.get(count);
			const { scores, bboxes, kps } = entry;

			for (let i = 0; i < count; i++) {
				const score = scores[i];
				if (score < scoreThreshold) continue;

				const cx = centers[i * 2];
				const cy = centers[i * 2 + 1];
				const bOff = i * 4;
				const x1 = Math.max(0, (cx - bboxes[bOff] * stride) / detScale);
				const y1 = Math.max(0, (cy - bboxes[bOff + 1] * stride) / detScale);
				const x2 = Math.min(imgW, (cx + bboxes[bOff + 2] * stride) / detScale);
				const y2 = Math.min(imgH, (cy + bboxes[bOff + 3] * stride) / detScale);

				const fw = x2 - x1;
				const fh = y2 - y1;
				if (fw < minFacePx || fh < minFacePx) continue;
				const aspect = fw / fh;
				if (aspect < 0.45 || aspect > 2.0) continue;

				const kOff = i * 10;
				const landmarks = [
					[(cx + kps[kOff] * stride) / detScale, (cy + kps[kOff + 1] * stride) / detScale],
					[(cx + kps[kOff + 2] * stride) / detScale, (cy + kps[kOff + 3] * stride) / detScale],
					[(cx + kps[kOff + 4] * stride) / detScale, (cy + kps[kOff + 5] * stride) / detScale],
					[(cx + kps[kOff + 6] * stride) / detScale, (cy + kps[kOff + 7] * stride) / detScale],
					[(cx + kps[kOff + 8] * stride) / detScale, (cy + kps[kOff + 9] * stride) / detScale],
				];

				candidates.push({
					score: Number(score.toFixed(4)),
					bbox: [Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)],
					landmarks,
				});
			}
		}

		const faces = nms(candidates, 0.4);
		return {
			imgWidth: imgW,
			imgHeight: imgH,
			fullRgb: returnFullRgb ? fullRgb : null,
			faces,
		};
	}

	return {
		detectInImage,
		async dispose() {
			await detSession.release();
		},
	};
}

/**
 * Create a reusable ONNX face detection + recognition engine.
 */
export async function createFaceEngine({ cacheDir, packName = 'buffalo_l', scoreThreshold = 0.65, minFacePx = 36 }) {
	const [{ recPath }, detector] = await Promise.all([
		ensureModels(cacheDir, packName),
		createFaceDetectorOnly({ cacheDir, packName, scoreThreshold, minFacePx }),
	]);

	const recSession = await ort.InferenceSession.create(recPath, {
		executionProviders: ['cpu'],
		graphOptimizationLevel: 'all',
	});

	const recInputName = recSession.inputNames[0];
	const recOutputName = recSession.outputNames[0];

	async function extractFacesFromImage(imagePath) {
		const { imgWidth: imgW, imgHeight: imgH, fullRgb, faces } = await detector.detectInImage(imagePath, {
			returnFullRgb: true,
		});
		const results = [];

		for (const face of faces) {
			const alignedData = warpAlignedFaceTensor(fullRgb, imgW, imgH, face.landmarks);
			if (!alignedData) continue;

			const recTensor = new ort.Tensor('float32', alignedData, [1, 3, REC_INPUT_SIZE, REC_INPUT_SIZE]);
			const recOut = await recSession.run({ [recInputName]: recTensor });
			const embedding = l2Normalize(recOut[recOutputName].data);

			// Compute frontality heuristic [0..1] from horizontal symmetry of eyes relative to nose
			const leftEyeX = face.landmarks[0][0];
			const rightEyeX = face.landmarks[1][0];
			const noseX = face.landmarks[2][0];
			const eyeSpan = Math.abs(rightEyeX - leftEyeX);
			const eyeMidX = (leftEyeX + rightEyeX) / 2;
			const yawOffset = eyeSpan > 1 ? Math.abs(noseX - eyeMidX) / eyeSpan : 1;
			const frontality = Number(Math.max(0, 1 - yawOffset * 2).toFixed(3));

			const sharpness = computeFaceSharpnessFromRgb(fullRgb, imgW, imgH, face.bbox);

			results.push({
				bbox: face.bbox,
				landmarks: face.landmarks.map(([x, y]) => [Math.round(x), Math.round(y)]),
				score: face.score,
				frontality,
				sharpness,
				embedding: Array.from(embedding, (v) => Number(v.toFixed(5))),
			});
		}

		return {
			imgWidth: imgW,
			imgHeight: imgH,
			faces: results,
		};
	}

	return {
		extractFacesFromImage,
		async dispose() {
			await Promise.all([detector.dispose(), recSession.release()]);
		},
	};
}
