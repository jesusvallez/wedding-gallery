import fs from 'node:fs';
import path from 'node:path';
import type { GalleryManifest } from '../types/gallery';
import { getGalleryConfig } from './gallery-config';

export function loadGalleryManifest(): GalleryManifest {
	const config = getGalleryConfig();
	const emptyManifest: GalleryManifest = {
		title: config.title,
		dateISO: config.dateISO,
		dateLabel: config.dateLabel,
		totalPhotos: 0,
		hero: null,
		scenes: [],
		photos: [],
	};

	const root = process.cwd();
	const manifestPath = path.join(root, 'src', 'data', 'gallery.json');

	if (!fs.existsSync(manifestPath)) {
		return emptyManifest;
	}

	try {
		const raw = fs.readFileSync(manifestPath, 'utf8');
		const parsed = JSON.parse(raw) as GalleryManifest;
		const firstPhoto = parsed.photos?.[0];

		if (!firstPhoto) {
			return emptyManifest;
		}

		const sampleGridFile = path.join(root, 'public', firstPhoto.gridSrc.replace(/^\/+/, ''));
		if (!fs.existsSync(sampleGridFile)) {
			return emptyManifest;
		}

		return {
			...parsed,
			title: config.title,
			dateISO: config.dateISO,
			dateLabel: config.dateLabel,
			hero: parsed.hero
				? {
						...parsed.hero,
						alt: `Fotografía de portada de ${config.title}`,
					}
				: null,
		};
	} catch {
		return emptyManifest;
	}
}
