// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* big_map_core.js - the pure part of big-cluster-map: its settings, the map
 * layout they make, when the map is taken over, and the shaders. No I/O, so
 * the tests run it as it is. Node 8: no optional chaining, no ??.
 *
 * Two modes:
 * - behind (the default): the phone's map stays where Maps on cluster draws
 *   it, in BMW's map area under the gauges, and an invisible layer on
 *   cluster-render's `panel` target makes the cluster take its media widget
 *   (slot 0x200) off screen while `panel` shows (cluster-render README.md
 *   "Preloading"), so the map shows behind both gauges with every BMW
 *   readout in front.
 * - big: the phone's map hosted on `panel` (1920x720, over BMW's gauges) in
 *   a rect of the driver's choosing, made by Maps on cluster as a map layout
 *   of that rect's shape (waze-on-cluster README.md "Map layouts").
 *   Everything outside the rect stays BMW's. */

const PANEL_W = 1920;
const PANEL_H = 720;
const ID = 'big-cluster-map';
const LAYOUT_NAME = 'big';
const LAYOUT = ID + '/' + LAYOUT_NAME;

/* What the rect may never cover, in panel pixels. Estimated from a photo of
 * a 1 Series F40 cluster (iDrive 7, Comfort view): the speed readout and the
 * speedometer's inner edge end near x 600, and the bottom bar (gear, drive
 * mode, outside temperature, range, the speed limit sign) starts near y 640.
 * They hold the rect clear of both, whatever the settings say; check them on
 * the car with the calibration grid. */
const LIMITS = { left: 600, bottom: 640 };

/* The default rect: from just right of the speedometer to near the panel's
 * right edge, over the rev counter and the media widget (the cluster takes
 * the widget off screen while `panel` shows, cluster-render README.md
 * "Preloading"), above the bottom bar. */
const MODES = ['behind', 'big'];
const DEFAULTS = {
    enabled: true,
    mode: 'behind',
    x: 700,
    y: 40,
    w: 1180,
    h: 580,
    /* the phone keeps the car arrow and the route this far inside the rect */
    safe_margin: 48,
    /* a thin frame and rounded corners around the big map */
    frame: true,
    /* the calibration grid over the whole panel */
    calibrate: false
};

/* How long the map must be shown before the big map takes it, and missing
 * before it gives it back (a reconnect or a short freeze keeps it). */
const SHOW_AFTER_MS = 1000;
const HIDE_AFTER_MS = 5000;
/* status.json is written whenever the status changes; while the map shows,
 * its page (frame rate, bytes) changes every second. Older than this while
 * it says "showing": Maps on cluster is not running, so no big map. */
const STATUS_STALE_MS = 5000;

function int(v, dflt) {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && isFinite(n) ? Math.round(n) : dflt;
}

function bool(v, dflt) {
    if (v === true || v === 1 || v === '1' || v === 'on' || v === 'true' || v === 'yes') return true;
    if (v === false || v === 0 || v === '0' || v === 'off' || v === 'false' || v === 'no') return false;
    return dflt;
}

/* The settings from a parsed config object (anything: a missing or broken
 * file gives the defaults), held to what the cluster and the limits take.
 * Returns { cfg, notes }: notes says what was changed and why. */
function normalize(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const notes = [];
    if (r.mode !== undefined && MODES.indexOf(r.mode) < 0)
        notes.push('mode ' + r.mode + ' -> ' + DEFAULTS.mode + ': one of ' + MODES.join(', '));
    const cfg = {
        enabled: bool(r.enabled, DEFAULTS.enabled),
        mode: MODES.indexOf(r.mode) >= 0 ? r.mode : DEFAULTS.mode,
        x: int(r.x, DEFAULTS.x),
        y: int(r.y, DEFAULTS.y),
        w: int(r.w, DEFAULTS.w),
        h: int(r.h, DEFAULTS.h),
        safe_margin: int(r.safe_margin, DEFAULTS.safe_margin),
        frame: bool(r.frame, DEFAULTS.frame),
        calibrate: bool(r.calibrate, DEFAULTS.calibrate)
    };
    const clamp = (k, lo, hi, why) => {
        const v = Math.min(Math.max(cfg[k], lo), hi);
        if (v !== cfg[k]) notes.push(k + ' ' + cfg[k] + ' -> ' + v + ': ' + why);
        cfg[k] = v;
    };
    /* the limits first, then the sizes the renderer's video layers take:
     * w a multiple of 4 from 64, h even from 32 */
    clamp('x', LIMITS.left, PANEL_W - 64, 'the speedometer stays visible (left limit ' + LIMITS.left + ')');
    clamp('y', 0, LIMITS.bottom - 32, 'inside the panel, above the bottom bar');
    clamp('w', 64, PANEL_W - cfg.x, 'inside the panel');
    clamp('h', 32, LIMITS.bottom - cfg.y, 'the bottom bar stays visible (bottom limit ' + LIMITS.bottom + ')');
    const w4 = cfg.w - (cfg.w % 4), h2 = cfg.h - (cfg.h % 2);
    if (w4 !== cfg.w) notes.push('w ' + cfg.w + ' -> ' + w4 + ': a multiple of 4');
    if (h2 !== cfg.h) notes.push('h ' + cfg.h + ' -> ' + h2 + ': even');
    cfg.w = w4;
    cfg.h = h2;
    const maxMargin = Math.floor(Math.min((cfg.w - 8) / 2, (cfg.h - 16) / 2));
    clamp('safe_margin', 0, Math.max(0, maxMargin), 'the safe area is at least 8x16');
    return { cfg: cfg, notes: notes };
}

/* The map layout for the rect (README.md "Map layouts": w 64-1920 and a
 * multiple of 4, h an even 32-720, safe inside it and at least 8x16). */
function layoutFor(cfg) {
    const m = cfg.safe_margin;
    return {
        name: LAYOUT_NAME,
        w: cfg.w,
        h: cfg.h,
        safe: { w: cfg.w - 2 * m, h: cfg.h - 2 * m, x: m, y: m }
    };
}

/* The host message's options for the rect. */
function hostFor(cfg) {
    return { target: 'map', x: cfg.x, y: cfg.y, w: cfg.w, h: cfg.h, layout: LAYOUT };
}

/* Whether Maps on cluster shows the map, from status.json's text and age:
 * state "showing" on the cluster, and fresh. */
function mapShowing(text, ageMs) {
    if (typeof text !== 'string' || !text) return false;
    let s;
    try { s = JSON.parse(text); } catch (e) { return false; }
    if (!s || typeof s !== 'object') return false;
    if (s.state !== 'showing' || s.cluster === 0) return false;
    return typeof ageMs === 'number' && ageMs >= 0 && ageMs <= STATUS_STALE_MS;
}

/* When the big map shows: the map shown for SHOW_AFTER_MS, and kept until it
 * has been missing for HIDE_AFTER_MS. */
class Debounce {
    constructor() {
        this.on = false;
        this.since = null;   /* when the input last differed from this.on */
    }

    update(input, nowMs) {
        if (input === this.on) {
            this.since = null;
            return this.on;
        }
        if (this.since === null) this.since = nowMs;
        if (nowMs - this.since >= (input ? SHOW_AFTER_MS : HIDE_AFTER_MS)) {
            this.on = input;
            this.since = null;
        }
        return this.on;
    }

    reset() {
        this.on = false;
        this.since = null;
    }
}

/* The frame over the big map: see-through inside, a thin light line round
 * it, the corners outside its rounded edge black (the cluster's background),
 * and the map's outer rows fading into it. It is the host's anchor
 * (cluster-render PROTOCOL.md "Hosting from layers"): the map is drawn just
 * under it. u_size: the rect in pixels; u_line: 1 to draw the line and fade. */
const FRAME_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec2 u_size;',
    'uniform float u_line;',
    'void main() {',
    '    vec2 p = v_uv * u_size;',
    '    vec2 half_size = u_size * 0.5;',
    '    float r = 28.0;',
    '    vec2 q = abs(p - half_size) - (half_size - vec2(r));',
    '    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;',
    '    float outside = smoothstep(-0.5, 0.5, d);',
    '    float line = u_line * (1.0 - smoothstep(1.0, 2.5, abs(d + 2.0)));',
    '    float fade = u_line * 0.55 * (1.0 - smoothstep(0.0, 18.0, -d));',
    '    float a = max(outside, max(line * 0.7, fade));',
    '    vec3 c = mix(vec3(0.0), vec3(0.75, 0.8, 0.85), line * (1.0 - outside));',
    '    gl_FragColor = vec4(c, a);',
    '}'
].join('\n');

/* The behind mode's layer: nothing drawn. While it shows, `panel` is on
 * screen, so the cluster takes its media widget off and the map under the
 * gauges shows whole. VEIL_RECT: a corner of the panel, the smallest a layer
 * the service takes there. */
const VEIL_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'void main() { gl_FragColor = vec4(0.0); }'
].join('\n');
const VEIL_RECT = { x: 0, y: 0, w: 64, h: 32 };

/* The calibration grid over the whole panel: a line every 40 px, brighter
 * every 200 px, the rect in green, and what the limits keep clear tinted red.
 * u_rect: x, y, w, h; u_limits: left, bottom. */
const GRID_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec4 u_rect;',
    'uniform vec2 u_limits;',
    'void main() {',
    '    vec2 p = v_uv * vec2(' + PANEL_W.toFixed(1) + ', ' + PANEL_H.toFixed(1) + ');',
    '    vec4 c = vec4(0.0);',
    '    vec2 m40 = mod(p, 40.0);',
    '    vec2 m200 = mod(p, 200.0);',
    '    if (m40.x < 1.0 || m40.y < 1.0) c = vec4(1.0, 1.0, 1.0, 0.18);',
    '    if (m200.x < 2.0 || m200.y < 2.0) c = vec4(1.0, 1.0, 0.3, 0.55);',
    '    if (p.x < u_limits.x || p.y >= u_limits.y) c = max(c, vec4(1.0, 0.1, 0.1, 0.22));',
    '    vec2 lo = u_rect.xy, hi = u_rect.xy + u_rect.zw;',
    '    bool inside = p.x >= lo.x && p.y >= lo.y && p.x < hi.x && p.y < hi.y;',
    '    bool edge = inside && (p.x < lo.x + 4.0 || p.y < lo.y + 4.0 || p.x >= hi.x - 4.0 || p.y >= hi.y - 4.0);',
    '    if (edge) c = vec4(0.1, 1.0, 0.3, 0.95);',
    '    gl_FragColor = c;',
    '}'
].join('\n');

module.exports = {
    PANEL_W: PANEL_W,
    PANEL_H: PANEL_H,
    ID: ID,
    LAYOUT: LAYOUT,
    LIMITS: LIMITS,
    MODES: MODES,
    DEFAULTS: DEFAULTS,
    SHOW_AFTER_MS: SHOW_AFTER_MS,
    HIDE_AFTER_MS: HIDE_AFTER_MS,
    STATUS_STALE_MS: STATUS_STALE_MS,
    normalize: normalize,
    layoutFor: layoutFor,
    hostFor: hostFor,
    mapShowing: mapShowing,
    Debounce: Debounce,
    FRAME_FS: FRAME_FS,
    VEIL_FS: VEIL_FS,
    VEIL_RECT: VEIL_RECT,
    GRID_FS: GRID_FS
};
