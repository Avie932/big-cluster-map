// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* node test/test_core.js - big_map_core.js: settings, layout, status, debounce. */
const assert = require('assert');
const core = require('../big_map_core.js');

let n = 0;
function t(name, fn) { fn(); n++; console.log('ok ' + n + ' ' + name); }

t('defaults are valid and unchanged', () => {
    const r = core.normalize(null);
    assert.deepStrictEqual(r.cfg, core.DEFAULTS);
    assert.deepStrictEqual(r.notes, []);
});

t('the mode is behind by default, big on request, anything else the default', () => {
    assert.strictEqual(core.DEFAULTS.mode, 'behind');
    assert.strictEqual(core.normalize({ mode: 'big' }).cfg.mode, 'big');
    const r = core.normalize({ mode: 'huge' });
    assert.strictEqual(r.cfg.mode, 'behind');
    assert.ok(r.notes.some((s) => /mode huge/.test(s)));
});

t('a broken value takes the default', () => {
    const r = core.normalize({ x: 'abc', w: null, enabled: 'maybe' });
    assert.strictEqual(r.cfg.x, core.DEFAULTS.x);
    assert.strictEqual(r.cfg.w, core.DEFAULTS.w);
    assert.strictEqual(r.cfg.enabled, core.DEFAULTS.enabled);
});

t('strings from the command line are numbers and switches', () => {
    const r = core.normalize({ x: '720', h: '500', frame: 'off', calibrate: 'on' });
    assert.strictEqual(r.cfg.x, 720);
    assert.strictEqual(r.cfg.h, 500);
    assert.strictEqual(r.cfg.frame, false);
    assert.strictEqual(r.cfg.calibrate, true);
});

t('the speedometer is never covered: x held at the left limit', () => {
    const r = core.normalize({ x: 0, w: 1880 });
    assert.strictEqual(r.cfg.x, core.LIMITS.left);
    assert.ok(r.cfg.x + r.cfg.w <= core.PANEL_W);
    assert.ok(r.notes.some((s) => /speedometer/.test(s)));
});

t('the bottom bar is never covered: y + h held at the bottom limit', () => {
    const r = core.normalize({ y: 100, h: 720 });
    assert.ok(r.cfg.y + r.cfg.h <= core.LIMITS.bottom, JSON.stringify(r.cfg));
    const r2 = core.normalize({ y: 700, h: 100 });
    assert.ok(r2.cfg.y + r2.cfg.h <= core.LIMITS.bottom, JSON.stringify(r2.cfg));
    assert.ok(r2.cfg.h >= 32);
});

t('the rect stays inside the panel', () => {
    for (const raw of [{ x: 1900, w: 500 }, { x: 5000 }, { w: 99999, h: 99999 }, { x: -50, y: -50 }]) {
        const c = core.normalize(raw).cfg;
        assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= core.PANEL_W && c.y + c.h <= core.PANEL_H, JSON.stringify(c));
        assert.ok(c.x >= core.LIMITS.left && c.y + c.h <= core.LIMITS.bottom, JSON.stringify(c));
    }
});

t('w is a multiple of 4 and h even (the renderer\'s video sizes)', () => {
    const c = core.normalize({ w: 1001, h: 333 }).cfg;
    assert.strictEqual(c.w % 4, 0);
    assert.strictEqual(c.h % 2, 0);
});

t('the layout follows the rules of Maps on cluster', () => {
    for (const raw of [null, { w: 64, h: 32 }, { safe_margin: 500 }, { safe_margin: -3 }, { w: 1300, h: 600, x: 600, y: 0 }]) {
        const c = core.normalize(raw).cfg;
        const l = core.layoutFor(c);
        assert.ok(/^[a-z0-9][a-z0-9_-]{0,31}$/.test(l.name));
        assert.ok(l.w >= 64 && l.w <= 1920 && l.w % 4 === 0, JSON.stringify(l));
        assert.ok(l.h >= 32 && l.h <= 720 && l.h % 2 === 0, JSON.stringify(l));
        assert.ok(l.safe.w >= 8 && l.safe.h >= 16, JSON.stringify(l));
        assert.ok(l.safe.x >= 0 && l.safe.y >= 0 && l.safe.x + l.safe.w <= l.w && l.safe.y + l.safe.h <= l.h, JSON.stringify(l));
    }
});

t('the host names the layout and the rect', () => {
    const c = core.normalize(null).cfg;
    assert.deepStrictEqual(core.hostFor(c), { target: 'map', x: c.x, y: c.y, w: c.w, h: c.h, layout: 'big-cluster-map/big' });
});

t('the map shows only when Maps on cluster says so, freshly', () => {
    const showing = JSON.stringify({ ev: 'status', state: 'showing', cluster: 1 });
    assert.strictEqual(core.mapShowing(showing, 500), true);
    assert.strictEqual(core.mapShowing(showing, core.STATUS_STALE_MS + 1), false);
    assert.strictEqual(core.mapShowing(JSON.stringify({ state: 'showing', cluster: 0 }), 0), false);
    assert.strictEqual(core.mapShowing(JSON.stringify({ state: 'idle', cluster: 1 }), 0), false);
    assert.strictEqual(core.mapShowing(JSON.stringify({ state: 'frozen', cluster: 1 }), 0), false);
    assert.strictEqual(core.mapShowing('{broken', 0), false);
    assert.strictEqual(core.mapShowing(null, 0), false);
    assert.strictEqual(core.mapShowing('', 0), false);
});

t('debounce: on after SHOW_AFTER_MS, off after HIDE_AFTER_MS, a short gap keeps it', () => {
    const d = new core.Debounce();
    assert.strictEqual(d.update(true, 0), false);
    assert.strictEqual(d.update(true, core.SHOW_AFTER_MS - 1), false);
    assert.strictEqual(d.update(true, core.SHOW_AFTER_MS), true);
    assert.strictEqual(d.update(false, 2000), true);
    assert.strictEqual(d.update(false, 2000 + core.HIDE_AFTER_MS - 1), true);
    assert.strictEqual(d.update(true, 2000 + core.HIDE_AFTER_MS), true);   /* back in time: the gap is forgotten */
    assert.strictEqual(d.update(false, 10000), true);
    assert.strictEqual(d.update(false, 10000 + core.HIDE_AFTER_MS), false);
});

t('shaders are GLSL ES 1.00 with the uniforms the service sets', () => {
    assert.ok(/^#version 100\n/.test(core.FRAME_FS) && /uniform vec2 u_size;/.test(core.FRAME_FS) && /uniform float u_line;/.test(core.FRAME_FS));
    assert.ok(/^#version 100\n/.test(core.GRID_FS) && /uniform vec4 u_rect;/.test(core.GRID_FS) && /uniform vec2 u_limits;/.test(core.GRID_FS));
    assert.ok(/vec2\(1920\.0, 720\.0\)/.test(core.GRID_FS));
});

console.log('all ' + n + ' passed');
