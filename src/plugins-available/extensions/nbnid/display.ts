const ENTITIES: Record<string, string> = {
    '&quot;': '"', '&#x27;': "'", '&lt;': '<', '&gt;': '>', '&#x2F;': '/', '&#x5C;': '\\', '&#96;': '`', '&amp;': '&',
};

/** Undoes the escape() that the core's profile and register forms apply, and makes the name fit on one line. */
export function plainDisplayName(stored: string): string {
    return stored
        .replace(/&(?:quot|#x27|lt|gt|#x2F|#x5C|#96|amp);/g, (entity) => ENTITIES[entity])
        .replace(/[\r\n]+/g, '');
}
