// SPDX-License-Identifier: GPL-2.0-or-later
//
// Decoding clipboard images and turning them into St content for the UI.
// Everything stays in memory.

import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Cogl from 'gi://Cogl';
import St from 'gi://St';

import * as Png from './png.js';

// Images with more pixels are not decoded. Decoding needs width × height × 4
// bytes, whatever size the PNG file has (a few KB can declare 20000×20000).
export const MAX_PIXELS = 40_000_000;

// Reads the dimensions from the PNG header without decoding. Null if `bytes`
// is not a PNG.
export function pngSize(bytes) {
    try {
        const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
        const head = stream.read_bytes(Png.HEADER_BYTES, null).toArray();
        stream.close(null);
        return Png.pngSize(head);
    } catch {
        return null;
    }
}

// Decodes `bytes` scaled to `width` × `height` in a worker thread, so the
// compositor does not stall. Resolves to the pixbuf, or null on failure.
export function decodeAsync(bytes, width, height) {
    return new Promise(resolve => {
        try {
            const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, width, height, true, null,
                (_obj, res) => {
                    try {
                        resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                    } catch {
                        resolve(null);
                    } finally {
                        stream.close(null);
                    }
                });
        } catch {
            resolve(null);
        }
    });
}

// Scales `pixbuf` to fit maxW × maxH (never upscales) and returns
// {content, width, height, bytes}, or null on failure. `bytes` is the
// memory the texture needs.
export function toContent(pixbuf, maxW, maxH) {
    try {
        const w = pixbuf.get_width(), h = pixbuf.get_height();
        const scale = Math.min(1, maxW / w, maxH / h);
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));
        const scaled = scale < 1
            ? pixbuf.scale_simple(tw, th, GdkPixbuf.InterpType.BILINEAR)
            : pixbuf;
        const format = scaled.get_has_alpha()
            ? Cogl.PixelFormat.RGBA_8888
            : Cogl.PixelFormat.RGB_888;
        const content = St.ImageContent.new_with_preferred_size(tw, th);
        const pixels = scaled.read_pixel_bytes();
        const stride = scaled.get_rowstride();
        try {
            // GNOME 48+: the CoglContext comes first.
            const ctx = global.stage.context.get_backend().get_cogl_context();
            content.set_bytes(ctx, pixels, format, tw, th, stride);
        } catch {
            content.set_bytes(pixels, format, tw, th, stride);
        }
        return {content, width: tw, height: th, bytes: tw * th * 4};
    } catch (e) {
        console.warn(`clipwarden: thumbnail failed: ${e.message}`);
        return null;
    }
}
