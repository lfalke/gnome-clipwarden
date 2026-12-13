// SPDX-License-Identifier: GPL-2.0-or-later
//
// PNG header parsing. Pure JavaScript, so it can be unit-tested.

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Number of leading bytes pngSize() needs.
export const HEADER_BYTES = 24;

// Returns {width, height} from the IHDR chunk of PNG data (a Uint8Array of
// at least HEADER_BYTES), or null if it is not a PNG.
export function pngSize(head) {
    if (!head || head.length < HEADER_BYTES)
        return null;
    if (SIGNATURE.some((b, i) => head[i] !== b))
        return null;
    // 4-byte chunk length, then the chunk type, which must be IHDR first.
    if (String.fromCharCode(...head.slice(12, 16)) !== 'IHDR')
        return null;
    const u32 = o => ((head[o] << 24) >>> 0) + (head[o + 1] << 16) + (head[o + 2] << 8) + head[o + 3];
    const width = u32(16), height = u32(20);
    if (width === 0 || height === 0)
        return null;
    return {width, height};
}

// Size that fits `width` × `height` into maxW × maxH without upscaling.
export function fitSize(width, height, maxW, maxH) {
    const scale = Math.min(1, maxW / width, maxH / height);
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
}
