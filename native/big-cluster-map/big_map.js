// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* big_map.js - big-cluster-map: the phone's map behind BMW's gauges with
 * nothing of BMW's over it but its readouts (mode behind), or big over the
 * rev counter (mode big), on the iDrive 7 cluster (README.md).
 *
 *   node big_map.js                      the service (big-cluster-map.service, as root)
 *   node big_map.js show                 the settings in use, and what was changed in them
 *   node big_map.js set mode=big ...     change settings (mode, x, y, w, h, safe_margin, frame, enabled, calibrate)
 *   node big_map.js calibrate on|off     the calibration grid
 *   node big_map.js enable | disable     the big map on or off
 *   node big_map.js reset                back to the defaults
 *
 * The service follows the settings file as it changes; no restart needed. */

const fs = require('fs');
const path = require('path');
const core = require('./big_map_core.js');

const CONFIG_PATH = process.env.BIG_MAP_CONFIG || '/var/opt/big-cluster-map/config.json';
const STATUS_PATH = process.env.BIG_MAP_STATUS || '/run/waze-on-cluster/status.json';
const CR_CLIENT = process.env.BIG_MAP_CR_CLIENT || '/var/opt/cluster-render/current/cluster_render_client.js';
const LAYOUTS_LIB = process.env.BIG_MAP_LAYOUTS_LIB || '/var/opt/waze-on-cluster/current/cluster_map_layouts.js';
const TICK_MS = 500;
const LAYOUT_RETRY_MS = 30000;

function readConfig(fsx, file) {
    let raw = null;
    try { raw = JSON.parse(fsx.readFileSync(file, 'utf8')); } catch (e) { raw = null; }
    return core.normalize(raw);
}

function writeConfig(fsx, file, cfg) {
    const dir = path.dirname(file);
    try { fsx.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const tmp = file + '.tmp';
    fsx.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o644 });
    fsx.renameSync(tmp, file);
}

function sameRect(a, b) {
    return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.safe_margin === b.safe_margin;
}

/* The service. deps (for the tests): ClusterRender, layouts (register),
 * fs, now(), log(line), configPath, statusPath, socketPath. */
class BigMap {
    constructor(deps) {
        this.d = deps;
        this.cfg = null;
        this.cfgText = null;
        this.showing = false;   /* the map is taken over now */
        this.shownMode = '';    /* the mode it was taken over in */
        this.debounce = new core.Debounce();
        this.layoutKey = '';    /* the layout last registered: "WxH+margin" */
        this.layoutPending = false;
        this.layoutRetryAt = 0;
        this.cr = null;
        this.frame = 0;
        this.veil = 0;
        this.grid = 0;
    }

    log(s) { this.d.log(s); }

    start() {
        this._loadConfig(true);
        const cr = new this.d.ClusterRender(core.ID, this.d.socketPath);
        this.cr = cr;
        const c = this.cfg;
        /* hidden until the map shows; content class, over the gauges, under
         * BMW's warnings (the cluster takes `panel` off screen for those) */
        this.frame = cr.effect({ target: 'panel', klass: 'content', x: c.x, y: c.y, w: c.w, h: c.h,
            visible: false, fs: core.FRAME_FS });
        cr.uniform(this.frame, 'u_size', [c.w, c.h]);
        cr.uniform(this.frame, 'u_line', [c.frame ? 1 : 0]);
        /* behind: draws nothing, only keeps `panel` on screen */
        this.veil = cr.effect({ target: 'panel', klass: 'ambient', x: core.VEIL_RECT.x, y: core.VEIL_RECT.y,
            w: core.VEIL_RECT.w, h: core.VEIL_RECT.h, visible: false, fs: core.VEIL_FS });
        this.grid = cr.effect({ target: 'panel', klass: 'overlay', z: 1000, visible: c.calibrate, fs: core.GRID_FS });
        cr.uniform(this.grid, 'u_rect', [c.x, c.y, c.w, c.h]);
        cr.uniform(this.grid, 'u_limits', [core.LIMITS.left, core.LIMITS.bottom]);
        cr.on('ready', () => {
            if (this.cfg.mode === 'big' && (!cr.hostLayers || !cr.hostLayout))
                this.log('cluster-render is too old for a map hosted in a layout (host_layers ' + (cr.hostLayers ? 1 : 0) +
                    ', host_layout ' + (cr.hostLayout ? 1 : 0) + '): the map stays at its normal size');
        });
        cr.on('refused', (op, ref, reason) => this.log('cluster-render refused ' + op + ': ' + reason));
        cr.on('hosting', (target, ev) => {
            if (target === 'map') this.log('big map ' + ev.state + (ev.reason ? ': ' + ev.reason : ''));
        });
        cr.on('quarantine', (reason) => { if (reason) this.log('kept off the cluster: ' + reason); });
        cr.connect();
        this._registerLayout();
    }

    stop() {
        if (!this.cr) return;
        this._show(false);
        this.cr.close();
        this.cr = null;
    }

    /* One step: the settings, Maps on cluster's status, the big map shown or not. */
    tick() {
        const now = this.d.now();
        this._loadConfig(false);
        if (this.layoutPending && now >= this.layoutRetryAt) this._registerLayout();
        let text = null, age = -1;
        try {
            const st = this.d.fs.statSync(this.d.statusPath);
            age = now - st.mtime.getTime();
            text = this.d.fs.readFileSync(this.d.statusPath, 'utf8');
        } catch (e) { text = null; }
        const want = this.cfg.enabled && core.mapShowing(text, age);
        this._show(this.debounce.update(want, now));
    }

    _loadConfig(first) {
        let text = null;
        try { text = this.d.fs.readFileSync(this.d.configPath, 'utf8'); } catch (e) { text = ''; }
        if (!first && text === this.cfgText) return;
        this.cfgText = text;
        let raw = null;
        try { raw = text ? JSON.parse(text) : null; } catch (e) { this.log('settings: not JSON, the defaults are used: ' + e.message); }
        const n = core.normalize(raw);
        n.notes.forEach((s) => this.log('settings: ' + s));
        const old = this.cfg;
        this.cfg = n.cfg;
        if (first || !this.cr) return;
        const c = this.cfg;
        this.log('settings: ' + JSON.stringify(c));
        if (!sameRect(old, c)) {
            this.cr.set(this.frame, { x: c.x, y: c.y, w: c.w, h: c.h });
            this.cr.uniform(this.frame, 'u_size', [c.w, c.h]);
            this.cr.uniform(this.grid, 'u_rect', [c.x, c.y, c.w, c.h]);
            this._registerLayout();
            if (this.showing && this.shownMode === 'big') this.cr.host('panel', core.hostFor(c));
        }
        if (old.mode !== c.mode) {
            this._registerLayout();
            /* taken over in the old mode: in the new one at once */
            if (this.showing) {
                this._show(false);
                this._show(true);
            }
        }
        if (old.frame !== c.frame) this.cr.uniform(this.frame, 'u_line', [c.frame ? 1 : 0]);
        if (old.calibrate !== c.calibrate) this.cr.set(this.grid, { visible: c.calibrate });
        if (!c.enabled) {
            this.debounce.reset();
            this._show(false);
        }
    }

    /* The layout of the rect's shape, registered with Maps on cluster (it
     * reaches the phone at its next connection); again after a failure. */
    _registerLayout() {
        /* only the big mode hosts the map in a layout */
        if (this.cfg.mode !== 'big') {
            this.layoutPending = false;
            return;
        }
        const l = core.layoutFor(this.cfg);
        const key = l.w + 'x' + l.h + '+' + this.cfg.safe_margin;
        if (key === this.layoutKey && !this.layoutPending) return;
        this.layoutPending = false;
        this.d.layouts.register(core.ID, [l], (err) => {
            if (err) {
                this.log('map layout ' + core.LAYOUT + ' ' + l.w + 'x' + l.h + ' not registered: ' + err.message);
                this.layoutPending = true;
                this.layoutRetryAt = this.d.now() + LAYOUT_RETRY_MS;
                return;
            }
            this.layoutKey = key;
            this.log('map layout ' + core.LAYOUT + ' ' + l.w + 'x' + l.h + ' registered: the phone takes it at its next connection');
        });
    }

    _show(on) {
        if (on === this.showing || !this.cr) return;
        this.showing = on;
        if (on) {
            this.shownMode = this.cfg.mode;
            if (this.shownMode === 'big') {
                this.cr.set(this.frame, { visible: true });
                this.cr.host('panel', core.hostFor(this.cfg));
                this.log('big map on at ' + this.cfg.x + ',' + this.cfg.y + ' ' + this.cfg.w + 'x' + this.cfg.h);
            } else {
                this.cr.set(this.veil, { visible: true });
                this.log('map behind the gauges: the media widget is off the cluster');
            }
        } else {
            if (this.shownMode === 'big') {
                this.cr.unhost('map');
                this.cr.set(this.frame, { visible: false });
                this.log('big map off: the map is back at its normal size');
            } else {
                this.cr.set(this.veil, { visible: false });
                this.log('map not shown: the cluster puts its media widget back');
            }
            this.shownMode = '';
        }
    }
}

function runService() {
    const log = (s) => console.log(new Date().toISOString() + ' ' + s);
    const ClusterRender = require(CR_CLIENT).ClusterRender;
    const layouts = require(LAYOUTS_LIB);
    const svc = new BigMap({ ClusterRender: ClusterRender, layouts: layouts, fs: fs, now: () => Date.now(), log: log,
        configPath: CONFIG_PATH, statusPath: STATUS_PATH, socketPath: process.env.BIG_MAP_CR_SOCKET });
    svc.start();
    const timer = setInterval(() => svc.tick(), TICK_MS);
    const end = () => { clearInterval(timer); svc.stop(); process.exit(0); };
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
    return svc;
}

/* The command line's changes; returns the exit code. */
function runCli(args, out) {
    const cmd = args[0];
    const cur = readConfig(fs, CONFIG_PATH).cfg;
    let next = null;
    if (cmd === 'show') {
        const n = readConfig(fs, CONFIG_PATH);
        out(JSON.stringify(n.cfg, null, 2));
        n.notes.forEach((s) => out('changed: ' + s));
        out('layout: ' + JSON.stringify(core.layoutFor(n.cfg)));
        return 0;
    } else if (cmd === 'enable' || cmd === 'disable') {
        next = Object.assign({}, cur, { enabled: cmd === 'enable' });
    } else if (cmd === 'calibrate' && (args[1] === 'on' || args[1] === 'off')) {
        next = Object.assign({}, cur, { calibrate: args[1] === 'on' });
    } else if (cmd === 'reset') {
        next = Object.assign({}, core.DEFAULTS);
    } else if (cmd === 'set' && args.length > 1) {
        next = Object.assign({}, cur);
        for (let i = 1; i < args.length; i++) {
            const m = /^([a-z_]+)=(.*)$/.exec(args[i]);
            if (!m || !(m[1] in core.DEFAULTS)) {
                out('unknown setting: ' + args[i] + ' (' + Object.keys(core.DEFAULTS).join(', ') + ')');
                return 2;
            }
            next[m[1]] = m[2];
        }
    } else {
        out('usage: node big_map.js [show | set key=value ... | calibrate on|off | enable | disable | reset]');
        return 2;
    }
    const n = core.normalize(next);
    n.notes.forEach((s) => out('changed: ' + s));
    writeConfig(fs, CONFIG_PATH, n.cfg);
    out(JSON.stringify(n.cfg));
    return 0;
}

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length) process.exit(runCli(args, (s) => console.log(s)));
    else runService();
}

module.exports = { BigMap: BigMap, runCli: runCli, readConfig: readConfig, writeConfig: writeConfig };
