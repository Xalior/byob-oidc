/// <reference lib="es2022.intl" />

const ENTITIES: Record<string, string> = {
    '&quot;': '"', '&#x27;': "'", '&lt;': '<', '&gt;': '>', '&#x2F;': '/', '&#x5C;': '\\', '&#96;': '`', '&amp;': '&',
};

/** Undoes the escape() that the core's profile and register forms apply, and makes the name fit on one line. */
export function plainDisplayName(stored: string): string {
    return stored
        .replace(/&(?:quot|#x27|lt|gt|#x2F|#x5C|#96|amp);/g, (entity) => ENTITIES[entity])
        .replace(/[\r\n]+/g, '');
}

const LABEL_MAX = 64;

/** The name that a user gives a Next, made to fit its column, or null when nothing is left of it. */
export function plainLabel(text: string): string | null {
    const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '').trim();
    let label = '';
    let length = 0;
    // A segment is what a reader sees as one character. The column counts code points.
    for (const { segment } of new Intl.Segmenter().segment(line)) {
        length += [...segment].length;
        if (length > LABEL_MAX) break;
        label += segment;
    }
    return label.trimEnd() || null;
}
