export interface HeroPhoto {
	src: string;
	width: number;
	height: number;
	alt: string;
}

export interface SceneMeta {
	slug: string;
	title: string;
	count: number;
	bannerSrc: string;
	bannerWidth: number;
	bannerHeight: number;
}

export interface PhotoItem {
	id: string;
	num: number;
	scene: string;
	filename: string;
	gridSrc: string;
	fullSrc: string;
	width: number;
	height: number;
	orientation: 'landscape' | 'portrait';
}

export interface PersonCluster {
	id: string;
	avatarSrc: string;
	count: number;
	photoIds: string[];
	name?: string;
}

export interface GalleryManifest {
	title: string;
	dateISO: string;
	dateLabel: string;
	totalPhotos: number;
	hero: HeroPhoto | null;
	scenes: SceneMeta[];
	photos: PhotoItem[];
	people: PersonCluster[];
}
