// node --test tools/equip_trial.test.mjs  不需連線或 Worker 原始碼
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function setup(handler) {
    const ctx = {
        window: {}, Vue: { component(name, def) { this.dialog = def; } }, console: { warn() {} }, AbortController,
        GameEquip: { PART_GAME_SLOT: { 5: 6 }, isCostumeItem: () => false, occupySlots: () => null, itemHasGrade: () => false },
        setTimeout(fn, ms) { if (ms < 15000) fn(); }, clearTimeout() {},
        async fetch(url, opts) {
            const data = await handler(url, JSON.parse(opts.body), opts.signal);
            const status = data.status || 200;
            return { status, ok: status === 200, json: async () => data };
        },
    };
    for (const file of ['equip_trial', 'auto_equip']) {
        runInNewContext(readFileSync(new URL('../js/' + file + '.js', import.meta.url), 'utf8'), ctx);
    }
    const { Trial } = ctx.window.EquipTrial;
    const app = {
        apiBaseUrl: '', skill: { DamageTypeIdx: 0 }, status: { classid: 'RK', HP: 1, SP: 2 },
        equipspartlist: Array.from({ length: 41 }, () => ({})),
        buildGameEquipRequest() { return { equips: [this.equipspartlist[5].gameItem.id] }; },
        AspdCap: () => 193, CombineEquipsAttribute() {}, ChangeWeapon() {},
        weapon: {}, subweapon: {}, gameItemNames: [],
    };
    Trial.prototype.runOne = function (c, eq) {
        assert.equal(eq.id, c[5].id);
        return { aspd: { id: eq.id }, atk: { id: eq.id }, matk: { id: eq.id }, state: { skill: app.skill } };
    };
    Trial.prototype.score = (r, rows) => {
        assert.ok(rows.every(x => x.id === r.aspd.id));
        return { primary: { avg: r.aspd.id } };
    };
    return { ...ctx.window, app, trial: new Trial(app), ctx };
}

const combos = n => Array.from({ length: n }, (_, i) => ({ 5: { id: i + 1 } }));
const ok = body => ({ results: body.combos ? body.combos.map(([id]) => ({ id })) : body.items.map(x => x.input) });

test('連線中斷及 503 拆批，保留順序、五段公式與後續批量', async () => {
    const sizes = [], counts = [];
    const { app, trial } = setup((url, body) => {
        if (body.combos) {
            sizes.push(body.combos.length);
            if (body.combos.length > 50) throw new TypeError('Failed to fetch');
        } else {
            counts.push(body.items.length);
            assert.equal(body.items.length % 5, 0);
            if (body.items.length > 75) return { status: 503 };
        }
        return ok(body);
    });
    app.skill = { DamageTypeIdx: 1, id: 'WL_CHAINLIGHTNING' };
    trial.begin();
    const res = await trial.evaluate(combos(209));
    assert.deepEqual(Array.from(res, x => x.metrics.primary.avg), combos(209).map(x => x[5].id));
    assert.deepEqual(sizes, [200, 100, 50, 50, 50, 50, 9]);
    assert.deepEqual(counts.slice(0, 3), [250, 125, 60]);
    assert.ok(counts.slice(2).every(n => n <= 60));
    await trial.end();
});

test('429 等待後原批重送，400 直接回報，回傳筆數須正確', async () => {
    let n = 0;
    const { EquipTrial } = setup(() => [{ status: 429 }, { results: [1] }, { status: 400 }, { results: [] }][n++]);
    const send = () => EquipTrial.postJSON('/compute-batch', { items: [1] });
    assert.equal((await send()).results[0], 1);
    await assert.rejects(send, /HTTP 400/);
    await assert.rejects(send, /筆數/);
    assert.equal(n, 4);
});

test('等待限流期間按停止，不再送出請求', async () => {
    let n = 0;
    const { EquipTrial } = setup(() => { n++; return { status: 429 }; });
    await assert.rejects(EquipTrial.postJSON('/compute-batch', {}, () => n > 0), /已停止/);
    assert.equal(n, 1);
});

test('請求逾時會中止，最小批次重試有上限', async () => {
    let calls = 0;
    const { ctx, EquipTrial } = setup((url, body, signal) => {
        calls++;
        signal.throwIfAborted();
    });
    ctx.setTimeout = fn => fn();
    await assert.rejects(EquipTrial.postJSON('/slot-pool', {}), /逾時/);
    assert.equal(calls, 3);
});

test('同一搜尋階段後半失敗，列出基準和已算好的前半並還原角色', async () => {
    let fails = 0;
    const { app, AutoEquip, EquipTrial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
        if (body.items && body.items[0].input.id > 144) { fails++; throw new TypeError('Failed to fetch'); }
        return ok(body);
    });
    app.gameItemNames = combos(160).map(x => [x[5].id, 'test', [6]]);
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
    const out = await AutoEquip.search(app, { lockItem: { 0: true } });
    assert.equal(fails, 7);
    assert.equal(out.evaluated, 145);
    assert.equal(out.results[0].score, 144);
    assert.match(out.warning, /compute-batch.*搜尋中斷/);
    assert.equal(EquipTrial.busy, false);
    assert.equal(app.equipspartlist[5].gameItem.id, 0);
    assert.equal(app.trialFullHpSp, false);
});

test('正常搜尋完成，最佳組合與基準分開，試算後恢復原裝備', async () => {
    const { app, AutoEquip, EquipTrial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    app.gameItemNames = [[25, 'test', [6]]];
    app.loadGameItemDesc = () => ({ 25: ['裝備：全職業'] });
    const out = await AutoEquip.search(app, { lockItem: { 0: true } });
    assert.equal(out.stopped, false);
    assert.equal(out.base.score, 0);
    assert.equal(out.results[0].score, 25);
    assert.equal(app.equipspartlist[5].gameItem.id, 0);
    assert.equal(EquipTrial.busy, false);
});

test('公式批次間停止時，Trial 直接回傳已完成的組合', async () => {
    let stop = false;
    const { trial } = setup((url, body) => ok(body));
    trial.begin();
    const out = await trial.evaluate(combos(160), () => { stop = true; }, () => stop);
    assert.equal(out.length, 150);
    assert.equal(out[149].metrics.primary.avg, 150);
    await trial.end();
});

test('25 組以下持續失敗時縮到單組，恢復後加回批量且不漏算', async () => {
    const sizes = [];
    let recovered = false;
    const { trial } = setup((url, body) => {
        if (body.combos) {
            sizes.push(body.combos.length);
            if (body.combos.length === 1) recovered = true;
            if (!recovered) throw new TypeError('Failed to fetch');
        }
        return ok(body);
    });
    trial.opt.equipBatch = 25;
    trial.begin();
    const out = await trial.evaluate(combos(48));
    assert.deepEqual(sizes.slice(0, 6), [25, 13, 7, 4, 2, 1]);
    assert.ok(sizes.slice(6).includes(8));
    assert.deepEqual(Array.from(out, x => x.metrics.primary.avg), combos(48).map(x => x[5].id));
    await trial.end();
});

test('裝備端點完全離線時單組仍失敗，有界停止並註明端點', async () => {
    const sizes = [];
    const { trial } = setup((url, body) => {
        sizes.push(body.combos.length);
        throw new TypeError('Failed to fetch');
    });
    trial.begin();
    await assert.rejects(trial.evaluate(combos(8)), /compute-equip-batch.*單組/);
    assert.deepEqual(sizes, [8, 4, 2, 1, 1, 1]);
    await trial.end();
});

test('只開放衣服，裝備端點最多接受六組時仍能完成搜尋', async () => {
    const sizes = [];
    const { app, AutoEquip, EquipTrial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        if (body.combos) {
            sizes.push(body.combos.length);
            if (body.combos.length > 6) throw new TypeError('Failed to fetch');
        }
        return ok(body);
    });
    app.gameItemNames = combos(48).map(x => [x[5].id, 'test', [6]]);
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
    const lockItem = Object.fromEntries(AutoEquip.SEARCH_PARTS.map(pi => [pi, pi !== 5]));
    const out = await AutoEquip.search(app, { lockItem });
    assert.deepEqual(sizes.slice(0, 5), [1, 48, 24, 12, 6]);
    assert.equal(out.stopped, false);
    assert.equal(out.results[0].score, 48);
    assert.equal(EquipTrial.busy, false);
});

test('四個服飾本體與詞條固定，含空本體仍可搜石，單獨鎖洞只保留該石', async () => {
    const parts = [11, 33, 34, 35];
    const pool = {
        cards: {}, items: {}, costume: { 11: [10], 33: [20], 34: [30], 35: [40] },
        options: { items: { 111: ['test'] }, pools: { test: [[{ id: 'ATK', max: 99 }]] } },
    };
    const { app, AutoEquip, ctx, trial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    const dialog = ctx.Vue.dialog;
    const ui = dialog.data();
    for (const pi of parts) {
        dialog.methods.toggleItem.call(ui, pi);
        assert.equal(ui.lockItem[pi], true);
        app.equipspartlist[pi].gameItem = { id: pi === 34 ? 0 : 100 + pi, refine: 7, slots: [1, 2, 0, 0] };
    }
    app.loadGameItemDesc = () => ({});
    app.buildGameEquipRequest = () => ({ equips: [parts.reduce((n, pi) => n + app.equipspartlist[pi].gameItem.slots[0], 0)] });
    trial.constructor.prototype.runOne = (c, eq) => ({ aspd: eq, atk: eq });
    const out = await AutoEquip.search(app, { debug: true, lockItem: { ...ui.lockItem, 0: true }, lockHole: { 33: [true] } });
    assert.equal(out.results[0].score, 81);
    for (const { state } of out.debug.all) {
        for (const pi of parts) {
            assert.equal(state[pi].id, pi === 34 ? 0 : 100 + pi);
            assert.equal(state[pi].refine, 7);
            assert.equal(state[pi].affix, undefined);
            assert.equal(state[pi].slots[1], 2);
        }
        assert.equal(state[33].slots[0], 1);
    }
    app.equipspartlist[11].gameItem.id = 999;
    app.onOption = () => {};
    AutoEquip.applyState(app, out.results[0].state);
    assert.equal(app.equipspartlist[11].gameItem.id, 999);
    assert.deepEqual(parts.map(pi => app.equipspartlist[pi].gameItem.slots[0]), [10, 1, 30, 40]);
});
