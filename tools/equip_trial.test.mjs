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
    const score = Trial.prototype.score;
    Trial.prototype.runOne = function (c, eq) {
        assert.equal(eq.id, c[5].id);
        return { aspd: { id: eq.id }, atk: { id: eq.id }, matk: { id: eq.id }, state: { skill: app.skill } };
    };
    Trial.prototype.score = (r, rows) => {
        assert.ok(rows.every(x => x.id === r.aspd.id));
        return { primary: { avg: r.aspd.id } };
    };
    return { ...ctx.window, app, trial: new Trial(app), ctx, score };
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
        if (body.items && body.items[0].input.id >= 144) { fails++; throw new TypeError('Failed to fetch'); }
        return ok(body);
    });
    app.gameItemNames = combos(160).map(x => [x[5].id, 'test', [6]]);
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
    const out = await AutoEquip.search(app, { lockItem: { 0: true } });
    assert.equal(fails, 7);
    assert.equal(out.base.score, 0);
    assert.equal(out.evaluated, 144);
    assert.equal(out.results[0].score, 143);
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
    assert.deepEqual(sizes.slice(0, 4), [48, 24, 12, 6]);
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

// 模擬 191 封頂。A 解放攻速換增傷，B 的補速裝在單件排名墊底。
async function speedCase(options = {}, penalty = 0, custom = null) {
    const { app, ctx, AutoEquip, trial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    ctx.GameEquip.PART_GAME_SLOT[6] = 7;
    app.AspdCap = () => 191;
    const a = [1, 2], b = [10, 11, 12, 13, 14, 15, 16, 17];
    app.gameItemNames = [...a.map(id => [id, 'A', [6]]), ...b.map(id => [id, 'B', [7]])];
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
    for (const [pi, id] of [[5, 1], [6, 10]]) app.equipspartlist[pi].gameItem = { id, refine: 12, slots: [0, 0, 0, 0] };
    function metrics(x, y) {
        const aspd = 188 + (x === 1 ? 3 : 0) + (y === 17 ? 3 : 0);
        const avg = 100 + (x === 2 ? 20 : 0) - (y === 17 ? 8 : y - 10) - (x === 2 && y === 17 ? penalty : 0);
        if (custom) return custom(x, y, avg);
        return { primary: { avg }, aspd, dps: avg * 50 / (200 - Math.min(191, aspd)) };
    }
    trial.constructor.prototype.runOne = c => ({ aspd: {}, atk: {}, m: metrics(c[5].id, c[6].id) });
    trial.constructor.prototype.score = r => r.m;
    const out = await AutoEquip.search(app, { target: 'dps', lockItem: { 0: true }, ...options });
    const optimum = Math.max(...a.flatMap(x => b.map(y => metrics(x, y)).filter(m => !options.minStats?.cri || m.cri >= options.minStats.cri).map(m => m.dps)));
    return { out, optimum };
}

test('封頂後重新分配攻速，與 16 組窮舉的最佳 DPS 相同', async t => {
    const { out, optimum } = await speedCase();
    const best = out.results[0];
    t.diagnostic(JSON.stringify({ evaluated: out.evaluated, dps: best.metrics.dps, optimum }));
    assert.equal(best.metrics.dps, optimum);
    assert.ok(out.evaluated <= 12);
    assert.equal(best.state[5].id, 2);
    assert.equal(best.state[6].id, 17);
    assert.equal(best.metrics.aspd, 191);
});

test('單下目標帶 ASPD 下限也能互換，未設定門檻則保留純增傷', async () => {
    const { out } = await speedCase({ target: 'damage', minStats: { aspd: 191 } });
    assert.equal(out.results[0].score, 112);
    const free = await speedCase({ target: 'damage' });
    assert.equal(free.out.results[0].score, 120);
});

test('攻速互換尊重部位鎖與實際套裝損失', async () => {
    const locked = await speedCase({ lockItem: { 0: true, 6: true } });
    assert.equal(locked.out.results[0].state[6].id, 10);
    const lost = await speedCase({}, 25);
    assert.equal(lost.out.results[0].score, lost.optimum);
});

test('跨部位交換與預篩保留鎖定卡片，仍能搜尋另一洞', async () => {
    const { app, AutoEquip, trial } = setup((url, body) => {
        if (url === '/slot-pool') return { pool: { cards: { 5: [91, 92] }, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    app.gameItemNames = [[1, 'A', [6], 0, 2]];
    app.equipspartlist[5].gameItem = { id: 1, refine: 12, slots: [91, 0, 0, 0] };
    app.loadGameItemDesc = () => ({});
    trial.constructor.prototype.score = r => ({ primary: { avg: r.combo[5].slots[1] + 1 }, aspd: 191 });
    trial.constructor.prototype.runOne = combo => ({ aspd: {}, atk: {}, combo });
    const out = await AutoEquip.search(app, { debug: true, target: 'dps', lockItem: { 5: true }, lockHole: { 5: [true] } });
    assert.ok(out.debug.all.every(r => r.state[5].slots[0] === 91));
    assert.equal(out.results[0].state[5].slots[1], 92);
});

// 同一組 2×8 的候選，B 的補償裝單換墊底，合併後才是最佳解。
for (const axis of ['vctReduction', 'gcdReduction', 'fixedReduction', 'fixedPercent', 'castStat', 'skillCrit', 'cri']) {
    test('門檻交換符合窮舉：' + axis, async t => {
        const options = axis === 'cri' ? { minStats: { cri: 100 } } : {};
        const { out, optimum } = await speedCase(options, 0, (x, y, damage) => {
            const reserve = (x === 1 ? 1 : 0) + (y === 17 ? 1 : 0);
            const m = { aspd: 191, castTime: 0, delayTime: 0.2, primary: { avg: damage } };
            if (axis === 'skillCrit') {
                m.skillCrit = reserve * 100;
                m.critPremium = damage / 2;
                m.primary.avg = reserve ? damage : damage / 2;
            } else if (axis === 'cri') {
                m.cri = reserve * 100;
            } else {
                m[axis] = reserve * (axis === 'castStat' ? 530 : 100);
                if (axis === 'gcdReduction') m.delayTime = reserve ? 0.2 : 0.5;
                else m.castTime = reserve ? 0 : 0.3;
            }
            m.dps = m.primary.avg / (m.castTime + m.delayTime);
            return m;
        });
        t.diagnostic(JSON.stringify({ axis, evaluated: out.evaluated, dps: out.results[0].metrics.dps, optimum }));
        assert.equal(out.results[0].metrics.dps, optimum);
        assert.equal(out.results[0].state[6].id, 17);
    });
}

test('試算引擎保留未截斷的詠唱、共延、面板 CRI 與技能暴擊率', () => {
    const { app, trial, score } = setup(() => {});
    Object.assign(app, {
        ApplyATKResult() {}, ComputeCastDelay() {}, SkillCritRateRaw: () => 110,
        currentDamageMetrics: () => ({ primary: { kind: 'critexp', avg: 160 }, dps: 800 }),
    });
    const state = {
        skill: app.skill, attritube: { EQVCTP: -115, FCT: -0.5, FCTP: -25, GCD: -85, CRI: 90 },
        computeattribute: { CastDEXINT: 560, CastTime: 0, DelayTime: 0.2,
            SkillDamage_min: 90, SkillDamage_max: 110, SkillDamageCRI_min: 150, SkillDamageCRI_max: 170 },
    };
    const m = score.call(trial, { state }, [{ finalAspd: 194 }, {}]);
    assert.deepEqual([m.castStat, m.vctReduction, m.fixedReduction, m.fixedPercent, m.gcdReduction], [560, 115, 0.5, 25, 85]);
    assert.deepEqual([m.cri, m.skillCrit, m.critPremium, m.primary.avg, m.dps], [90, 110, 60, 160, 800]);
    app.currentDamageMetrics = () => ({ primary: { kind: 'single', avg: 100 } });
    assert.equal(score.call(trial, { state }, [{ finalAspd: 194 }, {}]).skillCrit, undefined);
});

test('多個門檻同時生效時只算一次，仍由實際 DPS 排名', async () => {
    const { out, optimum } = await speedCase({ minStats: { cri: 100, aspd: 191 } }, 0, (x, y, damage) => {
        const reserve = (x === 1 ? 1 : 0) + (y === 17 ? 1 : 0);
        const castTime = reserve ? 0 : 0.1;
        const delayTime = reserve ? 0.2 : 0.4;
        return { aspd: 188 + 3 * reserve, cri: 95 + 5 * reserve, skillCrit: 95 + 5 * reserve,
            vctReduction: 95 + 5 * reserve, gcdReduction: 60 + 20 * reserve, castTime, delayTime,
            primary: { avg: damage }, dps: damage / (castTime + delayTime) };
    });
    assert.equal(out.results[0].score, optimum);
    assert.equal(out.results[0].ok, true);
    assert.equal(out.evaluated, 12);
});

async function landscape(deep, valley) {
    let requests = 0;
    const { app, AutoEquip, trial, ctx } = setup((url, body) => {
        requests++;
        if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    const parts = valley ? [5, 6, 7] : [5, 6, 7, 8, 9];
    app.gameItemNames = [];
    for (const pi of parts) {
        ctx.GameEquip.PART_GAME_SLOT[pi] = pi + 1;
        app.equipspartlist[pi].gameItem = { id: pi * 10, grade: 0, refine: pi < 8 ? 12 : 0, slots: [0, 0, 0, 0] };
        for (let k = 0; k < (valley ? 2 : 5); k++) app.gameItemNames.push([pi * 10 + k, 'test', [pi + 1]]);
    }
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
    trial.constructor.prototype.runOne = c => ({ aspd: {}, atk: {}, ids: parts.map(pi => c[pi].id % 10) });
    trial.constructor.prototype.score = ({ ids }) => {
        const n = ids.filter(Boolean).length;
        const avg = valley ? (n === 3 ? 150 : 100 - n) : 100 + ids.reduce((s, k) => s + (k === 1 ? 50 : -k), 0);
        return { primary: { avg }, aspd: 191, dps: avg };
    };
    const out = await AutoEquip.search(app, { deep, lockItem: { 0: true }, target: 'damage' });
    return { score: out.results[0].score, evaluated: out.evaluated, requests, stats: { ...out.pairStats } };
}

test('一般模式在五部位的明顯優勢案例保留最佳值', async t => {
    const result = await landscape(false, false);
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.score, 350);
    assert.ok(result.requests <= 10);
    assert.ok(result.stats.narrowed > 0);
});

test('深度模式能跨過單換與雙換均變弱的三件組合，結果可重現', async t => {
    const result = await landscape(true, true);
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.score, 150);
    assert.ok(result.stats.explored + result.stats.trades <= 72);
    assert.ok(result.stats.walkSteps >= 3);
    assert.deepEqual(result, await landscape(true, true));
});

test('深度搜尋剪枝仍保留互不衝突的三部位換法', async () => {
    const result = await landscape(true, false);
    assert.equal(result.score, 350);
    assert.ok(result.stats.tried >= 10);
    assert.ok(result.stats.pruned > 0);
    assert.ok(result.stats.explored + result.stats.trades <= 72);
});

// 兩件單換都變弱，互補乘區或合計跨過 CSP 階梯才贏。
for (const mode of ['physical', 'magic', 'asura']) {
    test('跨部位乘區搜尋對照窮舉 ' + mode, async t => {
        const { app, ctx, AutoEquip, trial } = setup((url, body) => {
            if (url === '/slot-pool') return { pool: { cards: {}, items: {}, costume: {} } };
            if (url === '/equip-sets') return { sets: [] };
            return ok(body);
        });
        ctx.GameEquip.PART_GAME_SLOT[6] = 7;
        const magic = mode === 'magic', asura = mode === 'asura';
        app.skill = { id: asura ? 'MO_EXTREMITYFIST' : 'TEST', DamageTypeIdx: magic ? 1 : 0,
            ranged: false, formula: asura ? '(8+DOWN(CSP/10))*100' : '100' };
        app.gameItemNames = [];
        for (const pi of [5, 6]) {
            app.equipspartlist[pi].gameItem = { id: pi * 10, grade: 0, refine: 12, slots: [0, 0, 0, 0] };
            for (let k = 0; k < 8; k++) app.gameItemNames.push([pi * 10 + k, 'test', [pi + 1]]);
        }
        app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['裝備：全職業']]));
        function simulate(i, j) {
            const a = Number(i === 7), b = Number(j === 7);
            const sp = 1000 + (a + b) * 6;
            const rate = asura ? (8 + Math.floor(sp / 10)) * 100 : 100;
            const x = asura ? 0 : 50 + a * 50 - b * 40;
            const y = asura ? 0 : 50 + b * 50 - a * 40;
            const avg = (1 - (i + j) / 10000) * rate * (1 + x / 100) * (1 + y / 100);
            const input = { skill: app.skill, status: { SP: sp }, status_total: {}, option: { SkillPercent: rate, EquipSkillAddDamage: magic ? 0 : y },
                attritube: magic ? { RaceMatkPercent: x, SizeMatkPercent: y } : { MELDP: x } };
            return { aspd: {}, [magic ? 'matk' : 'atk']: input, state: { skill: app.skill }, avg };
        }
        trial.constructor.prototype.runOne = c => simulate(c[5].id % 10, c[6].id % 10);
        trial.constructor.prototype.score = r => ({ primary: { avg: r.avg }, aspd: 191, dps: r.avg });
        const out = await AutoEquip.search(app, { lockItem: { 0: true }, target: 'damage' });
        const optimum = Math.max(...Array.from({ length: 64 }, (_, k) => simulate(k >> 3, k % 8).avg));
        t.diagnostic(JSON.stringify({ mode, evaluated: out.evaluated, best: out.results[0].score, optimum }));
        assert.equal(out.results[0].score, optimum);
        assert.ok(out.evaluated < 64);
    });
}

// 模擬相同頁面的多次搜尋，從伺服器部署版本判斷能否沿用。
function sessionCase() {
    const backend = { revision: 'v1', requests: [], failed: false };
    const { app, trial, ctx, AutoEquip } = setup((url, body) => {
        backend.requests.push(url);
        if (url === '/slot-pool') return backend.revision && body.ifRevision === backend.revision
            ? { revision: backend.revision, unchanged: true }
            : { revision: backend.revision, pool: { cards: {}, items: {}, costume: {} } };
        if (url === '/equip-sets') return { sets: [] };
        if (backend.failed && url === '/compute-batch') return { results: body.items.map(() => ({ error: 'test' })) };
        return ok(body);
    });
    ctx.GameEquip.PART_GAME_SLOT[6] = 7;
    const desc = {};
    app.gameEquipVersion = 'twroz';
    for (const pi of [5, 6]) {
        app.equipspartlist[pi].gameItem = { id: pi * 10, grade: 0, refine: 12, slots: [0, 0, 0, 0] };
        for (const id of [pi * 10, pi * 10 + 1, pi * 10 + 2]) {
            app.gameItemNames.push([id, 'test', [pi + 1]]);
            desc[id] = ['裝備：全職業'];
        }
    }
    app.loadGameItemDesc = () => desc;
    app.buildAllSetSnapshot = () => ({ status: app.status, enemy: app.enemy, skill: app.skill, Equip: app.equipspartlist });
    trial.constructor.prototype.runOne = c => ({ aspd: {}, atk: {}, a: c[5].id - 50, b: c[6].id - 60 });
    trial.constructor.prototype.score = ({ a, b }) => ({ primary: { avg: a === 2 && b === 2 ? 200 : 100 + a + b },
        dps: 100 - a - b, aspd: 190, hp: 100 - a - b });
    const run = (opt = {}) => AutoEquip.search(app, { target: 'damage', lockItem: { 0: true }, minorDiff: 0, ...opt });
    return { run, app, backend };
}

test('相同搜尋只查一次版本，目標與最低條件改變時沿用數值重新排名', async t => {
    const { run, backend } = sessionCase();
    const first = await run();
    const requests = backend.requests.length;
    backend.requests.length = 0;
    const repeat = await run();
    assert.equal(first.results[0].score, 200);
    assert.equal(repeat.evaluated, 0);
    assert.equal(repeat.reused, first.evaluated);
    assert.deepEqual(backend.requests, ['/slot-pool']);
    t.diagnostic(JSON.stringify({ first: requests, repeat: backend.requests.length, reused: repeat.reused }));
    const dps = await run({ target: 'dps' });
    assert.equal(dps.results[0].score, 100);
    assert.ok(dps.reused > 0);
    const limited = await run({ minStats: { hp: 100 } });
    assert.equal(limited.results[0].metrics.hp, 100);
});

test('一般轉深度接續舊候選，鎖定、排除與精煉上限生效', async () => {
    const { run } = sessionCase();
    await run();
    const deep = await run({ deep: true });
    assert.ok(deep.warmCount > 0 && deep.reused > 0);
    const same = await run({ deep: true });
    assert.equal(same.warmCount, deep.warmCount);
    assert.equal(same.evaluated, 0);
    assert.equal(same.results[0].score, deep.results[0].score);
    const locked = await run({ lockItem: { 0: true, 5: true }, exclude: [62] });
    assert.ok(locked.results.every(r => r.state[5].id === 50 && r.state[6].id !== 62));
    assert.ok(locked.reused > 0);
    const lower = await run({ maxRefine: 5 });
    assert.equal(lower.warmCount, 0);
});

test('更換敵人、技能、角色、部署版本或缺少版本時不誤用舊數值', async () => {
    const { run, app, backend } = sessionCase();
    await run();
    for (const change of [() => app.enemy = 2, () => app.skill.level = 5, () => app.status.STR = 99,
        () => backend.revision = 'v2', () => backend.revision = null, () => app.status.STR = 99]) {
        change();
        const out = await run();
        assert.equal(out.reused, 0);
        assert.equal(out.warmCount, 0);
        assert.ok(out.evaluated > 0);
    }
});

test('正式服職業沿用原轉職路線並辨識三、四轉專用裝備', () => {
    const { AutoEquip } = setup(() => {});
    const can = (job, title) => AutoEquip.canEquip(job, ['裝備 : ^777777' + title + '^000000'], 'twro');
    assert.ok(can('RK', '盧恩龍爵') && can('AB', '大主教系列') && can('ME', '機甲神匠'));
    assert.ok(can('RG', '皇家禁衛隊系列') && can('RA', '風鷹狩獵者'));
    assert.ok(can('KO', '流浪忍者') && !can('OB', '流浪忍者'));
    assert.ok(!can('RK', '修羅系列') && !can('ME', '盧恩龍爵'));
    assert.equal(AutoEquip.canEquip('RK', ['裝備：盧恩龍爵'], 'twroz'), false);
});

test('正式服以各洞 GRF 清單試算，遵守精煉下限與鎖定，保留服飾本體', async () => {
    const pool = { cards: { 5: [91] }, costume: { 35: [99] }, items: {
        450169: { minRefine: 9, slots: { 1: [310674], 2: [310727] } },
        20595: { minRefine: 0, slots: { 0: [29056], 1: [310661] } },
    } };
    const { app, AutoEquip, trial } = setup((url, body) => {
        if (url === '/slot-pool') return body.version === 'twro' ? { pool } : { status: 400 };
        if (url === '/equip-sets') return { sets: [] };
        return ok(body);
    });
    app.gameEquipVersion = 'twro';
    app.gameItemNames = [[450169, '星雲威力鎧甲', [6], 1, 1], [20595, '書包', [44]],
        ...[91, 99, 310674, 310727, 29056, 310661].map(id => [id, String(id), [-1]])];
    app.loadGameItemDesc = () => ({});
    app.equipspartlist[5].gameItem = { id: 450169, grade: 4, refine: 8, slots: [91, 0, 0, 0] };
    app.equipspartlist[35].gameItem = { id: 20595, slots: [29056, 0, 0, 0] };
    trial.constructor.prototype.runOne = c => ({ aspd: {}, atk: {}, c });
    trial.constructor.prototype.score = ({ c }) => ({ primary: { avg: [...c[5].slots, ...c[35].slots].filter(Boolean).length } });
    const run = () => AutoEquip.search(app, { lockItem: { 5: true }, lockHole: { 5: [true], 35: [true] } });
    const low = await run();
    assert.deepEqual(Array.from(low.results[0].state[5].slots), [91, 0, 0, 0]);
    app.equipspartlist[5].gameItem.refine = 9;
    const high = await run();
    const winner = high.results[0].state;
    assert.deepEqual(Array.from(winner[5].slots), [91, 310674, 310727, 0]);
    app.onOption = () => {};
    AutoEquip.applyState(app, winner);
    assert.equal(app.equipspartlist[35].gameItem.id, 20595);
    assert.deepEqual(Array.from(app.equipspartlist[35].gameItem.slots), [29056, 310661, 0, 0]);
});

function roAffixTrial({ chances = [100,100,10,30,33], refine = 12, count = 1 } = {}) {
    const options = {
        items: { 1: ['pool'] }, lineChance: { pool: chances }, minRefine: { pool: 9 },
        pools: { pool: chances.map((_, i) => [{ id: 'STR', max: i+1, chance: 0.01 }]) }
    };
    const { app, AutoEquip, trial } = setup((url, body) => {
        if (url === '/slot-pool') return { revision: 'test', pool: { items: {}, cards: {}, costume: {}, options } };
        if (url === '/equip-sets') return {sets: []};
        return ok(body);
    });
    app.gameEquipVersion = 'twro';
    app.gameItemNames = combos(count).map(x => [x[5].id, 'test', [6]]);
    app.loadGameItemDesc = () => Object.fromEntries(app.gameItemNames.map(([id]) => [id, ['防具等級：2','裝備：全職業']]));
    app.equipspartlist[5].gameItem = {id: 1, refine, slots: [0,0,0,0]};
    app.affixPartIndex = pi => pi === 5 ? 19 : -1;
    app.effecttypelist = [{id: 'STR'}];
    app.equipspartlist[19].effectlist = [];
    trial.constructor.prototype.runOne = c => {
        const value = (c[5].affix || []).reduce((v, a) => v + (a?.value || 0), 0);
        return { aspd: {}, atk: {}, m: {primary:{avg: 100 + value}} };
    };
    trial.constructor.prototype.score = r => r.m;
    const lockItem = Object.fromEntries(AutoEquip.SEARCH_PARTS.map(pi => [pi, pi !== 5 || count === 1]));
    return { app, run: opt => AutoEquip.search(app, { debug:true, maxRefine:refine, lockItem, ...opt }) };
}

test('RO 以整欄機率過濾，保留固定欄中的稀有效果與原索引', async () => {
    const { run } = roAffixTrial();
    const all = await run({skipRare:false});
    assert.equal(all.results[0].score,115);
    const filtered = await run({});
    assert.equal(filtered.results[0].score,108);
    assert.ok(filtered.debug.all.every(r => !r.state[5].affix?.[2] && !r.state[5].affix?.[3]));
    assert.equal((await run({rareLimit:33})).results[0].score,103);
    assert.equal((await run({rareLimit:100})).results[0].score,103);
});

test('RO 詞條門檻、未註明機率與已鎖定第三條', async () => {
    assert.equal((await roAffixTrial({refine:8}).run({})).results[0].score,100);
    assert.equal((await roAffixTrial({refine:9,chances:[100,100,null,70]}).run({})).results[0].score,110);
    const {app,run} = roAffixTrial();
    app.equipspartlist[19].effectlist = [1,2,9].map(EffectNumber => ({ EffectNumber, EffectType:{id:'STR'}, Enable:true }));
    const locked = await run({lockAffix:{5:[false,false,true]}});
    assert.equal(locked.results[0].state[5].affix[2].value,9);
    const free = await run({});
    assert.ok(free.results.every(x => x.state[5].affix && !x.state[5].affix[2]));
    assert.equal(app.equipspartlist[19].effectlist[2].EffectNumber,9);
});

test('RO 詞條快速搜尋縮減備選，未勾選仍預篩全部', async () => {
    const { run } = roAffixTrial({count:50});
    const ids = out => new Set(out.debug.all.map(r=>r.state[5].id));
    assert.equal(ids(await run({})).size,50);
    const fast = ids(await run({quickAffix:true}));
    assert.ok(fast.has(1));
    assert.equal(fast.size,25);
});

test('有空欄時套用後保留第三欄位置，關閉低機率搜尋時不把它視為第一欄', () => {
    const {app,EquipTrial} = setup(ok);
    app.affixPartIndex = () => 19;
    app.effecttypelist = [{id:'STR'}];
    EquipTrial.writeAffix(app,5,[null,null,{id:'STR',value:7}]);
    assert.equal(app.equipspartlist[19].effectlist.length,1);
    const line = EquipTrial.readAffix(app,5);
    assert.equal(line[0],null);
    assert.equal(line[2].value,7);
});

test('Zero 第三欄 20% 依門檻切換，其他欄不受影響', async () => {
    const {app,run} = roAffixTrial({chances:[100,100,20]});
    app.gameEquipVersion='twroz';
    assert.equal((await run({skipRare:false})).results[0].score,106);
    assert.equal((await run({rareLimit:20})).results[0].score,103);
    assert.equal((await run({rareLimit:19})).results[0].score,106);
    assert.equal((await run({})).results[0].score,103);
});

test('RO 不推薦被侵蝕武器，已鎖定的裝備保留', async () => {
    const {app,run} = roAffixTrial({count:3});
    app.gameItemNames[0] = [1,'被侵蝕的劍',[6,4]];
    const unlocked = await run({});
    assert.ok(unlocked.results.length && unlocked.results.every(x => x.state[5].id !== 1));
    const locked = await run({lockItem:{5:true}});
    assert.equal(locked.results[0].state[5].id,1);
});

async function levelSearch(pi, slot, rows, { version='twro', current=0, locked=false, quick=false }={}) {
    const { app, ctx, trial, AutoEquip } = setup((url, body) => {
        if (url === '/slot-pool') return {pool:{items:{},cards:{},costume:{}}};
        if (url === '/equip-sets') return {sets:[]};
        return ok(body);
    });
    ctx.GameEquip.PART_GAME_SLOT[pi] = slot;
    app.status.classid='GX';
    app.gameEquipVersion=version;
    app.gameItemNames=rows.map(([id,,slots])=>[id,'test',slots || [slot]]);
    app.loadGameItemDesc=()=>Object.fromEntries(rows.map(([id,level])=>[id,[level,'系列：短劍','裝備：全職業']]));
    if (current) app.equipspartlist[pi].gameItem={id:current,refine:12,slots:[0,0,0,0]};
    trial.constructor.prototype.runOne = c => ({aspd:{},atk:{},value:c[pi].id});
    trial.constructor.prototype.score = r => ({primary:{avg:r.value}});
    const lockItem=Object.fromEntries(AutoEquip.SEARCH_PARTS.map(p=>[p,locked || p!==pi]));
    const result=await AutoEquip.search(app,{lockItem,quickAffix:quick,debug:true});
    assert.equal(result.stopped,false);
    assert.ok(result.results.length);
    return result;
}

test('RO 主手、副手分辨五級武器與二級盾牌，不把要求等級或效果敘述當成等級', async () => {
    const rows=[[11,'武器等級 : ^7777775^000000',[4,3]],[12,'防具等級：2',[3]],
        [21,'武器等級：4',[4,3]],[22,'防具等級：1',[3]],[23,'要求等級：5',[4,3]],
        [24,'裝備武器等級：5 時',[4,3]],[25,'武器等級：6',[4,3]]];
    for (const [pi,slot,expected] of [[0,4,[11]],[1,3,[11,12]]]) {
        const out=await levelSearch(pi,slot,rows);
        const used=new Set(out.debug.all.map(x=>x.state[pi].id).filter(Boolean));
        assert.deepEqual(used,new Set(expected));
    }
});

test('RO 頭上、鎧甲、披肩、鞋只找二級，已穿低等裝僅鎖定時保留', async () => {
    const rows=[[11,'防具等級︰2'],[21,'防具等級：1'],[22,'要求等級：2'],[23,'防具等級：3']];
    for (const [pi,slot] of [[2,10],[5,2],[6,5],[7,6]]) {
        const out=await levelSearch(pi,slot,rows,{current:21,quick:pi===5});
        assert.equal(out.results[0].state[pi].id,11);
        assert.ok(out.results.every(x=>![21,22,23].includes(x.state[pi].id)));
    }
    assert.equal((await levelSearch(5,2,rows,{current:21,locked:true})).results[0].state[5].id,21);
});

test('RO 頭中、頭下、飾品、影子及 Zero 不受五武二防限制', async () => {
    for (const [pi,slot] of [[3,11],[4,12],[8,7],[9,8],[10,30],[36,31],[38,32],[37,33],[39,34],[40,35]]) {
        const out=await levelSearch(pi,slot,[[31,'防具等級：1']]);
        assert.equal(out.results[0].state[pi].id,31);
    }
    for (const version of ['twroz','roz-global']) {
        const out=await levelSearch(0,4,[[41,'武器等級：4',[4,3]]],{version});
        assert.equal(out.results[0].state[0].id,41);
    }
});
