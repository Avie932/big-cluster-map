// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* node test/test_service.js - big_map.js against cluster-render's own client
 * (../../cluster-render/js/cluster_render_client.js) talking to a fake
 * service on a local socket, a fake Maps on cluster layout command, and
 * real settings and status files in a temporary folder. The clock is the
 * test's. */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const core = require('../big_map_core.js');
const { BigMap } = require('../big_map.js');
/* cluster-render's client from an idrive-apps checkout beside this one, or BIG_MAP_CR_CLIENT */
const { ClusterRender } = require(process.env.BIG_MAP_CR_CLIENT ||
    path.join(__dirname, '../../cluster-render/js/cluster_render_client.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'big-map-'));
const CONFIG = path.join(tmp, 'config.json');
const STATUS = path.join(tmp, 'status.json');
const SOCK = process.platform === 'win32' ? '\\\\.\\pipe\\big-map-test-' + process.pid : path.join(tmp, 'render.sock');

/* The fake cluster-render: the protocol's framing (u32 length, type, body),
 * a hello that takes hosts from layers, layouts and cut-outs, and every JSON
 * message kept. */
function fakeService() {
    const svc = { msgs: [], clients: 0 };
    svc.server = net.createServer((sock) => {
        svc.clients++;
        svc.sock = sock;
        let buf = Buffer.alloc(0);
        sock.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 5) {
                const len = buf.readUInt32LE(0);
                if (buf.length < 4 + len) break;
                const type = buf[4];
                const body = buf.slice(5, 4 + len);
                buf = buf.slice(4 + len);
                if (type !== 0x4a) continue;
                const m = JSON.parse(body.toString('utf8'));
                svc.msgs.push(m);
                if (m.op === 'hello') {
                    const ev = Buffer.from(JSON.stringify({ ev: 'hello', backend: 'fake', targets: 'panel:1920x720 map:1088x480',
                        host_layers: 1, host_layout: 1, host_hide: 1, cutout: 1 }));
                    const out = Buffer.alloc(5 + ev.length);
                    out.writeUInt32LE(ev.length + 1, 0);
                    out[4] = 0x4a;
                    ev.copy(out, 5);
                    sock.write(out);
                }
            }
        });
        sock.on('error', () => {});
    });
    return new Promise((res) => svc.server.listen(SOCK, () => res(svc)));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms || 60));
const ops = (svc, op) => svc.msgs.filter((m) => m.op === op);
const last = (svc, op) => { const a = ops(svc, op); return a[a.length - 1]; };

function writeStatus(state, mtimeMs) {
    fs.writeFileSync(STATUS, JSON.stringify({ ev: 'status', state: state, cluster: 1, target: 'map' }));
    const t = new Date(mtimeMs);
    fs.utimesSync(STATUS, t, t);
}

let n = 0;
async function t(name, fn) { await fn(); n++; console.log('ok ' + n + ' ' + name); }

async function main() {
    const svc = await fakeService();
    let now = Date.now();
    const lines = [];
    const registered = [];
    let failNext = 1;   /* Maps on cluster not up yet at the first try */
    const layouts = {
        register: (owner, ls, cb) => {
            if (failNext > 0) { failNext--; setImmediate(() => cb(new Error('Maps on cluster is not reachable: ENOENT'))); return; }
            registered.push({ owner: owner, layouts: JSON.parse(JSON.stringify(ls)) });
            setImmediate(() => cb(null));
        }
    };
    const bm = new BigMap({ ClusterRender: ClusterRender, layouts: layouts, fs: fs, now: () => now,
        log: (s) => lines.push(s), configPath: CONFIG, statusPath: STATUS, socketPath: SOCK });

    await t('big mode: starts with the frame, the veil and the grid hidden, nothing hosted', async () => {
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'big' }));
        bm.start();
        await wait(150);
        const layers = ops(svc, 'layer');
        assert.strictEqual(layers.length, 3, JSON.stringify(layers));
        const frame = layers[0], veil = layers[1], grid = layers[2];
        assert.strictEqual(veil.visible, 0);
        assert.strictEqual(frame.target, 'panel');
        assert.strictEqual(frame.kind, 'effect');
        assert.strictEqual(frame.visible, 0);
        assert.strictEqual(frame.exclusive, undefined, 'never exclusive: BMW\'s gauges outside the rect stay');
        assert.deepStrictEqual([frame.x, frame.y, frame.w, frame.h], [core.DEFAULTS.x, core.DEFAULTS.y, core.DEFAULTS.w, core.DEFAULTS.h]);
        assert.strictEqual(grid.visible, 0);
        assert.strictEqual(grid.class, 'overlay');
        assert.strictEqual(ops(svc, 'host').length, 0);
        assert.ok(lines.some((s) => /not registered/.test(s)), lines.join('\n'));
    });

    await t('the layout is registered again after a failure', async () => {
        now += 30000;
        bm.tick();
        await wait();
        assert.strictEqual(registered.length, 1);
        assert.strictEqual(registered[0].owner, 'big-cluster-map');
        assert.deepStrictEqual(registered[0].layouts, [core.layoutFor(core.DEFAULTS)]);
    });

    await t('no status file: no big map', async () => {
        bm.tick();
        now += 2000;
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'host').length, 0);
    });

    await t('the map showing for a second: the frame shows and the map is hosted in the rect', async () => {
        writeStatus('showing', now);
        bm.tick();
        now += 500;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'host').length, 0, 'not before SHOW_AFTER_MS');
        now += 600;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        const h = last(svc, 'host');
        assert.ok(h, 'hosted');
        assert.deepStrictEqual(h, { op: 'host', into: 'panel', target: 'map', x: 700, y: 40, w: 1180, h: 580, shown: 1,
            layout: 'big-cluster-map/big' });
        const set = ops(svc, 'set').filter((m) => m.visible === 1);
        assert.strictEqual(set.length, 1);
    });

    await t('a short drop keeps the big map', async () => {
        writeStatus('starting', now);
        now += 2000;
        bm.tick();
        writeStatus('showing', now);
        now += 500;
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'unhost').length, 0);
    });

    await t('a stale status (Maps on cluster stopped) gives the map back after HIDE_AFTER_MS', async () => {
        const stale = now;
        now += core.STATUS_STALE_MS + 1;
        bm.tick();
        now += core.HIDE_AFTER_MS;
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'unhost').length, 1);
        assert.deepStrictEqual(last(svc, 'unhost'), { op: 'unhost', into: 'panel', target: 'map' });
        assert.strictEqual(last(svc, 'set').visible, 0);
        assert.ok(stale < now);
    });

    await t('new settings move the frame, re-register the layout, and host again while shown', async () => {
        writeStatus('showing', now);
        bm.tick();
        now += 1100;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        const hosts = ops(svc, 'host').length;
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'big', x: 650, y: 20, w: 1001, h: 601, calibrate: true }));
        now += 500;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        const sets = ops(svc, 'set');
        assert.ok(sets.some((m) => m.x === 650 && m.y === 20 && m.w === 1000 && m.h === 600), JSON.stringify(sets));
        assert.ok(sets.some((m) => m.visible === 1 && m.ref === 3), 'the grid shown');
        const u = ops(svc, 'uniform').filter((m) => m.name === 'u_size');
        assert.strictEqual(u[u.length - 1].v, '1000 600');
        assert.strictEqual(ops(svc, 'host').length, hosts + 1);
        assert.deepStrictEqual([last(svc, 'host').x, last(svc, 'host').w, last(svc, 'host').h], [650, 1000, 600]);
        assert.strictEqual(registered[registered.length - 1].layouts[0].w, 1000);
        assert.ok(lines.some((s) => /w 1001 -> 1000/.test(s)), lines.join('\n'));
    });

    await t('settings that would cover the speedometer or the bottom bar are held back', async () => {
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'big', x: 0, y: 0, w: 1920, h: 720 }));
        bm.tick();
        await wait();
        const h = last(svc, 'host');
        assert.ok(h.x >= core.LIMITS.left && h.y + h.h <= core.LIMITS.bottom, JSON.stringify(h));
    });

    await t('disabled: the map goes back at once', async () => {
        const unhosts = ops(svc, 'unhost').length;
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'big', enabled: false }));
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'unhost').length, unhosts + 1);
        now += 5000;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        assert.strictEqual(ops(svc, 'unhost').length, unhosts + 1);
        assert.ok(!bm.showing);
    });

    await t('a reconnect of cluster-render sends the layers again, the host only while shown', async () => {
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'big' }));
        writeStatus('showing', now);
        bm.tick();
        now += 1100;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        assert.ok(bm.showing);
        svc.msgs.length = 0;
        svc.sock.destroy();
        await wait(600);
        assert.ok(ops(svc, 'hello').length === 1, JSON.stringify(svc.msgs.map((m) => m.op)));
        assert.strictEqual(ops(svc, 'layer').length, 3);
        assert.strictEqual(ops(svc, 'host').length, 1, 'the client library sends the host again');
    });

    await t('behind mode while the big map shows: the map goes back under the gauges, the veil shows', async () => {
        assert.ok(bm.showing);
        svc.msgs.length = 0;
        const reg = registered.length;
        fs.writeFileSync(CONFIG, JSON.stringify({ mode: 'behind' }));
        now += 500;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        assert.deepStrictEqual(ops(svc, 'unhost').map((m) => m.target), ['map']);
        assert.strictEqual(ops(svc, 'host').length, 0);
        const sets = ops(svc, 'set');
        assert.ok(sets.some((m) => m.ref === 1 && m.visible === 0), 'the frame hidden: ' + JSON.stringify(sets));
        assert.ok(sets.some((m) => m.ref === 2 && m.visible === 1), 'the veil shown: ' + JSON.stringify(sets));
        assert.strictEqual(registered.length, reg, 'no layout registered for behind');
        assert.ok(bm.showing);
    });

    await t('behind mode: the veil goes with the map, and comes back with it, never hosting', async () => {
        svc.msgs.length = 0;
        writeStatus('idle', now);
        now += 500;
        bm.tick();
        now += core.HIDE_AFTER_MS;
        bm.tick();
        await wait();
        assert.ok(ops(svc, 'set').some((m) => m.ref === 2 && m.visible === 0), JSON.stringify(svc.msgs));
        assert.ok(!bm.showing);
        writeStatus('showing', now);
        bm.tick();
        now += 1100;
        writeStatus('showing', now);
        bm.tick();
        await wait();
        assert.ok(ops(svc, 'set').some((m) => m.ref === 2 && m.visible === 1));
        assert.strictEqual(ops(svc, 'host').length, 0);
        assert.strictEqual(ops(svc, 'unhost').length, 0);
    });

    await t('behind mode: the veil draws nothing, in a corner, under everything', async () => {
        const veil = { fs: core.VEIL_FS, rect: core.VEIL_RECT };
        assert.ok(/gl_FragColor = vec4\(0\.0\)/.test(veil.fs));
        assert.deepStrictEqual(veil.rect, { x: 0, y: 0, w: 64, h: 32 });
    });

    await t('stop takes the map back and closes', async () => {
        svc.msgs.length = 0;
        bm.stop();
        await wait();
        assert.ok(ops(svc, 'set').some((m) => m.ref === 2 && m.visible === 0), JSON.stringify(svc.msgs));
    });

    svc.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('all ' + n + ' passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
