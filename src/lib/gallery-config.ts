export interface GalleryConfig {
  title: string
  heroLines: string[]
  dateISO: string
  dateLabel: string
}

const DEFAULT_TITLE = "Wedding Gallery"

function formatDateParts(rawDate?: string): {
  dateISO: string
  dateLabel: string
} {
  let date: Date | null = null
  const trimmed = rawDate?.trim() ?? ""

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split("-").map(Number)
    const candidate = new Date(year, month - 1, day)
    if (!Number.isNaN(candidate.getTime())) {
      date = candidate
    }
  }

  if (!date) {
    date = new Date()
  }

  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, "0")
  const dd = String(date.getDate()).padStart(2, "0")
  const dateISO = `${yyyy}-${mm}-${dd}`
  const dateLabel = new Intl.DateTimeFormat("es-ES", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date)

  return { dateISO, dateLabel }
}

function splitHeroLines(title: string): string[] {
  const trimmed = title.trim()

  const conjMatch = trimmed.match(/^(.+?)\s+(y|Y|&)\s+(.+)$/)
  if (conjMatch) {
    return [conjMatch[1], `${conjMatch[2]} ${conjMatch[3]}`]
  }

  const words = trimmed.split(/\s+/).filter(Boolean)
  if (words.length <= 1) return words
  const mid = Math.ceil(words.length / 2)
  return [words.slice(0, mid).join(" "), words.slice(mid).join(" ")]
}

export function getGalleryConfig(): GalleryConfig {
  const envTitle = (
    import.meta.env.GALLERY_TITLE ??
    process.env.GALLERY_TITLE ??
    ""
  ).trim()
  const envDate = (
    import.meta.env.GALLERY_DATE ??
    process.env.GALLERY_DATE ??
    ""
  ).trim()

  const title = envTitle || DEFAULT_TITLE
  const { dateISO, dateLabel } = formatDateParts(envDate)

  return {
    title,
    heroLines: splitHeroLines(title),
    dateISO,
    dateLabel,
  }
}
