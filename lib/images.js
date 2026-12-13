// SPDX-License-Identifier: GPL-2.0-or-later
//
// Decoding clipboard images and turning them into St content for the UI.
// Everything stays in memory.

import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Cogl from 'gi://Cogl';
import St from 'gi://St';

export function decode(bytes) {
    try {
        const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
        const pixbuf = GdkPixbuf.Pixbuf.new_from_stream(stream, null);
        stream.close(null);
        return pixbuf;
    } catch {
        return null;
    }
}

// Scales `pixbuf` to fit maxW × maxH (never upscales) and returns
// {content, width, height}, or null on failure.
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
        return {content, width: tw, height: th};
    } catch (e) {
        console.warn(`clipwarden: thumbnail failed: ${e.message}`);
        return null;
    }
}
