/**
 * Helpers for extracting media from Ed Discussion XML documents.
 * Ed stores rich text as <document version="2.0">…</document> with
 * inline <image src="…"> tags. This module extracts image URLs
 * safely so Discord embeds can display them.
 */

export function extractImageUrls(xml: string | null | undefined): string[] {
	if (!xml || typeof xml !== 'string') {
		return [];
	}
	const trimmed = xml.trim();
	if (trimmed.length === 0) {
		return [];
	}
	const urls: string[] = [];
	const seen = new Set<string>();
	// Regex handles both double and single quoted src, case-insensitive.
	const re = /<image[^>]*\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
	let match: RegExpExecArray | null;
	while ((match = re.exec(trimmed)) !== null) {
		const raw = (match[1] ?? match[2] ?? '').trim();
		if (!raw || seen.has(raw)) {
			continue;
		}
		if (!isSupportedImageUrl(raw)) {
			continue;
		}
		seen.add(raw);
		urls.push(raw);
	}
	return urls;
}

export function extractFirstImageUrl(xml: string | null | undefined): string | null {
	const urls = extractImageUrls(xml);
	return urls.length > 0 ? urls[0] : null;
}

/**
 * Validate that a URL is safe to set as a Discord embed image.
 * - Must be https (http allowed but discouraged) and not contain whitespace.
 * - Length bounded to 2048 (Discord limit).
 * - Malformed or unsupported URLs are rejected rather than throwing.
 */
export function isSupportedImageUrl(url: string): boolean {
	if (!url || typeof url !== 'string') {
		return false;
	}
	const trimmed = url.trim();
	if (trimmed.length === 0 || trimmed.length > 2048) {
		return false;
	}
	if (/\s/.test(trimmed)) {
		return false;
	}
	// Allow http(s) only; Ed CDN is always https. Data URIs, blob:, etc. rejected.
	if (!/^https?:\/\//i.test(trimmed)) {
		return false;
	}
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
			return false;
		}
		// Host must be present
		if (!parsed.hostname) {
			return false;
		}
	} catch {
		return false;
	}
	return true;
}
