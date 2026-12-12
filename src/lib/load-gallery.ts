import fs from 'node:fs';
import path from 'node:path';
import type { GalleryManifest, PersonCluster } from '../types/gallery';
import { getGalleryConfig } from './gallery-config';

function loadPeopleClusters(root: string): PersonCluster[] {
	const facesPath = path.join(root, 'src', 'data', 'faces.json');
	if (!fs.existsSync(facesPath)) {
		return [];
	}

	try {
		const raw = fs.readFileSync(facesPath, 'utf8');
		const parsed = JSON.parse(raw) as { people?: PersonCluster[] };
		const people = Array.isArray(parsed.people) ? parsed.people : [];
		if (people.length === 0) {
			return [];
		}

		const sampleAvatar = path.join(root, 'public', people[0].avatarSrc.replace(/^\/+/, ''));
		if (!fs.existsSync(sampleAvatar)) {
			return [];
		}

		return people;
	} catch {
		return [];
	}
}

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
		people: [],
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
			people: loadPeopleClusters(root),
		};
	} catch {
		return emptyManifest;
	}
}
