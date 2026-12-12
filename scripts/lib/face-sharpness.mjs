import sharp from 'sharp';

const SHARP_SIZE = 96;

/**
 * Compute discrete Laplacian variance over a single-channel 96x96 grayscale buffer.
 * Evaluates inner pixels [1..size-2] to avoid border artifacts.
 */
function laplacianVariance(gray, size = SHARP_SIZE) {
	const innerCount = (size - 2) * (size - 2);
	let sum = 0;
	let sumSq = 0;

	for (let y = 1; y < size - 1; y++) {
		const row = y * size;
		const prevRow = (y - 1) * size;
		const nextRow = (y + 1) * size;
		for (let x = 1; x < size - 1; x++) {
			const lap =
				gray[prevRow + x] +
				gray[nextRow + x] +
				gray[row + x - 1] +
				gray[row + x + 1] -
				4 * gray[row + x];
			sum += lap;
			sumSq += lap * lap;
		}
	}

	const mean = sum / innerCount;
	const variance = sumSq / innerCount - mean * mean;
	return Number(Math.max(0, variance).toFixed(2));
}

/**
 * Inner 70% of the face bbox (eyes, nose, mouth) so background bokeh behind ears/hair
 * does not skew the focus measurement.
 */
function innerFaceRect(bbox, imgW, imgH) {
	const [x1, y1, x2, y2] = bbox;
	const bw = Math.max(2, x2 - x1);
	const bh = Math.max(2, y2 - y1);
	const insetX = bw * 0.15;
	const insetY = bh * 0.15;
	const left = Math.max(0, Math.min(imgW - 2, x1 + insetX));
	const top = Math.max(0, Math.min(imgH - 2, y1 + insetY));
	const width = Math.max(2, Math.min(imgW - left, bw - insetX * 2));
	const height = Math.max(2, Math.min(imgH - top, bh - insetY * 2));
	return { left, top, width, height };
}

/**
 * Compute normalized face sharpness (Laplacian variance at 96x96 grayscale)
 * directly from an in-memory raw RGB buffer using bilinear sampling.
 */
export function computeFaceSharpnessFromRgb(rgbBuf, imgW, imgH, bbox) {
	const { left, top, width, height } = innerFaceRect(bbox, imgW, imgH);
	const gray = new Float32Array(SHARP_SIZE * SHARP_SIZE);
	const stepX = (width - 1) / (SHARP_SIZE - 1);
	const stepY = (height - 1) / (SHARP_SIZE - 1);

	for (let dy = 0; dy < SHARP_SIZE; dy++) {
		const sy = top + dy * stepY;
		const y0 = Math.floor(sy);
		const y1 = Math.min(y0 + 1, imgH - 1);
		const fy = sy - y0;
		const rowOut = dy * SHARP_SIZE;

		for (let dx = 0; dx < SHARP_SIZE; dx++) {
			const sx = left + dx * stepX;
			const x0 = Math.floor(sx);
			const x1 = Math.min(x0 + 1, imgW - 1);
			const fx = sx - x0;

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

			gray[rowOut + dx] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		}
	}

	return laplacianVariance(gray, SHARP_SIZE);
}

/**
 * Decode an image once via sharp and compute sharpness for all face bboxes in it.
 * Used to enrich existing embeddings cache without re-running ONNX inference.
 */
export async function computeFaceSharpnessBatchFromFile(imagePath, bboxes) {
	if (!bboxes.length) return [];
	const { data, info } = await sharp(imagePath, { failOn: 'none' })
		.rotate()
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });

	return bboxes.map((bbox) => computeFaceSharpnessFromRgb(data, info.width, info.height, bbox));
}
