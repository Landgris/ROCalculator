/*
 * 裝備試算引擎（從自動配裝拆出來，裝備差異預覽 / 裝備貢獻度 / 自動配裝共用）。
 *
 * 直接沿用計算機本身的流程（onOption → BuildCompute*Input），所以試算結果跟手動換裝後畫面上的數字一致；Worker 只負責批次計算：
 *   1. /compute-equip-batch：多組裝備的效果（部位結果在同一批內快取）
 *   2. 套用每組的裝備效果、跑一次 onOption()，收集傷害／ASPD 公式輸入（不打網路、不存檔、不動面板）
 *   3. /compute-batch：多組傷害＋ASPD
 *   4. 逐組還原當時的狀態，套 ASPD → ComputeCastDelay → 套傷害結果 → currentDamageMetrics()（跟快速比較同一套主指標）
 *
 * 試算期間在 Vue instance 上暫時換掉會打網路／存檔／開關面板的方法，end() 時換回並還原裝備、重新正常計算一次。
 *
 *   const trial = new EquipTrial.Trial(window.evue);
 *   trial.begin();
 *   const out = await trial.evaluate([{ 0: { id: 1101, refine: 12, grade: 0, slots: [0,0,0,0] } }, ...]);
 *   await trial.end();
 *
 * 或一次做完（同一時間只會有一個試算在跑）：await EquipTrial.run(vm, combos)
 *
 * combo = { 部位 index: gameItem }：只寫要換的部位，其他部位維持開始時的裝備；gameItem 為 null = 清空該部位；{} = 目前的裝備。
 * 目前支援的傷害類型：0 物理、1 魔法（含 WL_CHAINLIGHTNING 4 段）。
 */
(function (global) {
    'use strict';

    const EQUIP_BATCH = 200;     // 每次 /compute-equip-batch 的組數（Worker 上限 200；約 20ms CPU，免費方案 10ms 會超過）
    const COMPUTE_BATCH = 300;   // 每次 /compute-batch 的筆數（Worker 上限 300）
    const SUPPORTED_DAMAGE_TYPES = [0, 1];
    // 試算時換掉的方法：網路、自動暫存、面板開關
    const OVERRIDE = ['FetchAndApplyATK', 'FetchAndApplyMATK', 'FetchAndApplyASPD', 'FetchAndApplyDual', 'FetchAndApplyMixed',
        'FetchAndApplyFalcon', 'FetchAndApplyDragonBreath', 'FetchAndApplyTrap', 'requestGameEquip', 'scheduleAutoSave',
        'OpenPanel', 'ClosePanel'];

    let activeTrials = 0; // 進行中的試算（直接用 Trial 的自動配裝也算）：技能比較等功能要等它結束才重算
    const emptyItem = () => ({ id: 0, refine: 0, grade: 0, slots: [0, 0, 0, 0], runeOpen: 0 });
    // 搜尋用的狀態另外帶 affix（詞條，最多 5 條）與 affixPool（用哪個詞條池）；undefined = 維持頁面上原本的詞條
    const cloneItem = (g) => {
        if (!g) return emptyItem();
        const o = Object.assign({}, g, { slots: (g.slots || [0, 0, 0, 0]).slice() });
        if (Array.isArray(g.affix)) o.affix = g.affix.slice();
        return o;
    };
    // 寫回頁面的 gameItem 不能帶 affix（會跑進存檔／分享連結），詞條另外寫進該部位的「詞條」欄
    const itemOnly = (g) => { const o = cloneItem(g); delete o.affix; delete o.affixPool; return o; };
    const affixIndexOf = (vm, pi) => (vm.affixPartIndex ? vm.affixPartIndex(pi) : -1);
    // 詞條 → 「詞條」欄的效果列（跟手動加的格式一樣）
    function writeAffix(vm, pi, affix) {
        const ai = affixIndexOf(vm, pi);
        if (ai < 0 || !vm.equipspartlist[ai]) return;
        // 例如影子箱前兩欄只有抗性，第三欄才有可計算效果。保留原欄位，避免下次搜尋錯鎖。
        const effects = [];
        (affix || []).forEach((o, k) => {
            if (!o) return;
            effects.push({
                EffectType: vm.effecttypelist.find(x => x.id === o.id) || { id: o.id, label: o.id },
                EffectNumber: o.value, targetId: o.targetId || null, Enable: !o.off,
                ...(k !== effects.length && k < 5 ? { affixLine: k } : {})
            });
        });
        vm.equipspartlist[ai].effectlist = effects;
    }
    function readAffix(vm, pi) {
        const ai = affixIndexOf(vm, pi);
        const list = ai > -1 && vm.equipspartlist[ai] ? vm.equipspartlist[ai].effectlist || [] : [];
        const result = [];
        for (const e of list) {
            const k = e?.affixLine;
            if (Number.isInteger(k) && k < 5) while (result.length < k) result.push(null);
            result.push(e && e.EffectType ? { id: e.EffectType.id, targetId: e.targetId || null, value: Number(e.EffectNumber) || 0, off: e.Enable === false } : null);
        }
        return result;
    }
    const shallow = (o) => Object.assign({}, o);

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    class TrialRequestError extends Error {
        constructor(url, reason, retryable = false) {
            super(url.split('/').pop() + '：' + reason);
            this.retryable = retryable;
        }
    }

    // 等待限流解除時也能停止，不把 429 當成批次過大。
    async function pause(ms, stop) {
        for (; ms > 0; ms -= 250) {
            if (stop && stop()) throw new TrialRequestError('', '已停止');
            await sleep(Math.min(250, ms));
        }
    }

    async function postJSON(url, body, stop, canSplit = false) {
        const payload = JSON.stringify(body);
        let retries = 0, limited = 0;
        for (;;) {
            if (stop && stop()) throw new TrialRequestError(url, '已停止');
            const started = Date.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            let res, json, failure;
            try {
                res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: payload, signal: controller.signal });
                if (res.status !== 429) {
                    if (!res.ok) {
                        const detail = await res.json().catch(() => null);
                        failure = new TrialRequestError(url, 'HTTP ' + res.status + (detail && detail.error ? ' ' + detail.error : ''),
                            res.status >= 500 || res.status === 408 || res.status === 413);
                    } else {
                        json = await res.json();
                    }
                }
            } catch (err) {
                failure = new TrialRequestError(url, controller.signal.aborted ? '請求逾時' :
                    err instanceof SyntaxError ? '回應格式錯誤' : '未收到完整回應（網路或伺服器異常）', true);
            } finally {
                clearTimeout(timer);
                if (failure || (res && res.status === 429)) {
                    const rows = body.combos || body.items || body.ids;
                    console.warn('[equip-trial] request', {
                        endpoint: url.split('/').pop(), count: rows ? rows.length : 1,
                        ms: Date.now() - started, status: res ? res.status : null,
                        timeout: controller.signal.aborted,
                    });
                }
            }
            if (failure) {
                if (!failure.retryable || canSplit || retries >= 2) throw failure;
                await pause(500 * ++retries, stop);
                continue;
            }
            if (res.status === 429) {
                if (++limited > 6) throw new TrialRequestError(url, '請求過於頻繁（HTTP 429），請稍後再試');
                await pause(10000, stop);
                continue;
            }
            const rows = body.combos || body.items;
            if (!json || json.error || (rows && (!Array.isArray(json.results) || json.results.length !== rows.length))) {
                throw new TrialRequestError(url, (json && json.error) || '回傳筆數異常');
            }
            return json;
        }
    }

    // 只重送未成功的區段。裝備最小一組，公式最小一整組攻速與傷害。
    async function requestBatch(trial, key, url, rows, makeBody, stop, align = n => n) {
        const state = trial.batchState[key];
        let failures = 0;
        for (;;) {
            const n = align(Math.min(rows.length, trial.opt[key]));
            if (n < 1) throw new Error('批次上限不足以容納一組公式');
            const next = align(Math.ceil(n / 2));
            const split = next > 0 && next < n;
            try {
                const result = await postJSON(url, makeBody(rows.slice(0, n)), stop, split);
                // 短暫故障不應讓餘下數千組一直逐筆送。只用滿批成功作為回升依據。
                if (n === trial.opt[key] && n < state.ceiling && ++state.good >= 4) {
                    trial.opt[key] = Math.min(n * 2, state.ceiling);
                    state.good = 0;
                }
                return result.results;
            } catch (err) {
                if (!err.retryable) throw err;
                if (!split) {
                    err.message += '（單組重試後仍未成功）';
                    throw err;
                }
                // 同一區段連續失敗可能是短暫斷線。避免一次故障永久壓低上限。
                if (state.lastFailed === n || next >= 12) {
                    state.ceiling = Math.min(state.ceiling, next);
                } else if (failures === 0) {
                    state.ceiling = Math.min(state.ceiling, Math.max(next, align(Math.min(12, n))));
                }
                state.lastFailed = n;
                state.good = 0;
                trial.opt[key] = next;
                console.warn('[equip-trial] split', key, n, '→', next);
                await pause(Math.min(2000, 250 * 2 ** failures++), stop);
            }
        }
    }

    class Trial {
        constructor(vm, opt) {
            this.vm = vm;
            this.opt = Object.assign({ equipBatch: EQUIP_BATCH, computeBatch: COMPUTE_BATCH, fullHpSp: true }, opt || {}); // 試穿、貢獻度、自動配裝都當 HP/SP 全滿
            this.batchState = {
                equipBatch: { good: 0, ceiling: this.opt.equipBatch },
                computeBatch: { good: 0, ceiling: this.opt.computeBatch },
            };
            this.active = false;
            this.cap = null;
        }

        get damageType() { return Number(this.vm.skill.DamageTypeIdx); }
        supported() { return SUPPORTED_DAMAGE_TYPES.includes(this.damageType); }

        begin() {
            const vm = this.vm;
            if (this.active) throw new Error('trial already active');
            if (!vm.status.classid) throw new Error('未選擇職業');
            if (!this.supported()) throw new Error('目前的傷害類型還不支援試算');
            this.base = {
                items: vm.equipspartlist.map(p => (p && p.gameItem ? cloneItem(p.gameItem) : null)),
                weapon: shallow(vm.weapon), subweapon: shallow(vm.subweapon), skill: shallow(vm.skill),
                gameEquipResult: vm.gameEquipResult, gameEquipEffectList: vm.gameEquipEffectList,
                lastGameEquipSig: vm.lastGameEquipSig, lastGameWeaponSig: vm.lastGameWeaponSig,
                gameWeaponHands: vm.gameWeaponHands, aspdDetail: vm.aspdDetail,
                // 結束時先放回這些，頁面重新計算完成前不會顯示最後一組試算的數字
                attritube: shallow(vm.attritube), status_total: shallow(vm.status_total), computeattribute: shallow(vm.computeattribute),
                // 各部位「詞條」欄原本的效果列（試算會改寫，結束時放回）
                affix: vm.equipspartlist.map((p, pi) => { const ai = affixIndexOf(vm, pi); return ai > -1 && vm.equipspartlist[ai] ? (vm.equipspartlist[ai].effectlist || []).slice() : null; }),
            };
            this.orig = {};
            for (const k of OVERRIDE) this.orig[k] = vm[k];
            // opt.fullHpSp（預設開）：目前 HP / SP 當全滿計算，結束時還原
            this.hpsp = { HP: vm.status.HP, SP: vm.status.SP };
            if (this.opt.fullHpSp) vm.trialFullHpSp = true;
            const cap = this.cap = { atk: null, matk: null, aspd: null };
            vm.FetchAndApplyATK = () => { cap.atk = vm.BuildComputeATKInput(); return Promise.resolve(); };
            vm.FetchAndApplyMATK = () => { cap.matk = vm.BuildComputeMATKInput(); return Promise.resolve(); };
            vm.FetchAndApplyASPD = (formula, input) => { cap.aspd = Object.assign({ formula }, input); return Promise.resolve(); };
            for (const k of ['FetchAndApplyDual', 'FetchAndApplyMixed', 'FetchAndApplyFalcon', 'FetchAndApplyDragonBreath', 'FetchAndApplyTrap']) {
                vm[k] = () => Promise.resolve();
            }
            vm.requestGameEquip = () => {};
            vm.scheduleAutoSave = () => {};
            vm.OpenPanel = () => {};
            vm.ClosePanel = () => {};
            this.applied = new Set();
            this.active = true;
            activeTrials++;
        }

        // 把 combo 套到 equipspartlist（先把上一組換過、這組沒換的部位還原）
        setParts(combo) {
            const vm = this.vm;
            for (const pi of this.applied) {
                if (!(pi in combo)) { vm.equipspartlist[pi].gameItem = this.base.items[pi] ? itemOnly(this.base.items[pi]) : emptyItem(); this.restoreAffix(pi); }
            }
            this.applied = new Set();
            for (const k of Object.keys(combo)) {
                const pi = Number(k);
                const g = combo[k];
                vm.equipspartlist[pi].gameItem = g ? itemOnly(g) : emptyItem();
                if (g && Array.isArray(g.affix)) writeAffix(vm, pi, g.affix); else this.restoreAffix(pi);
                this.applied.add(pi);
            }
        }
        restoreAffix(pi) {
            const ai = affixIndexOf(this.vm, pi), list = this.base.affix[pi];
            if (ai > -1 && list && this.vm.equipspartlist[ai]) this.vm.equipspartlist[ai].effectlist = list.slice();
        }

        // 套用一組的裝備效果並跑一次計算；回傳公式輸入與計分要還原的狀態
        runOne(combo, equipResult) {
            const vm = this.vm, cap = this.cap;
            this.setParts(combo);
            vm.applyGameEquipResult(equipResult); // 可能經由 ChangeWeapon 觸發 onOption
            cap.atk = cap.matk = cap.aspd = null;
            vm.onOption();
            return {
                atk: cap.atk, matk: cap.matk, aspd: cap.aspd,
                state: {
                    attritube: shallow(vm.attritube), status_total: shallow(vm.status_total),
                    weapon: shallow(vm.weapon), subweapon: shallow(vm.subweapon), skill: shallow(vm.skill),
                    computeattribute: shallow(vm.computeattribute), gameEquipResult: vm.gameEquipResult, mhp: Number(vm.status.MHP) || 0,
                },
            };
        }

        // 這一組要送 /compute-batch 的項目
        computeItems(run) {
            const items = [{ kind: 'aspd', input: run.aspd }];
            if (this.damageType === 0) items.push({ kind: 'atk', input: run.atk });
            else if (run.state.skill.id === 'WL_CHAINLIGHTNING') {
                for (let i = 0; i < 4; i++) items.push({ kind: 'matk', input: Object.assign({}, run.matk, { mflag: -i * 100 }) });
            } else items.push({ kind: 'matk', input: Object.assign({}, run.matk, { mflag: 0 }) });
            return items;
        }

        // 還原該組狀態 → 套 ASPD → 詠唱延遲 → 套傷害結果 → 主指標
        score(run, results) {
            const vm = this.vm, st = run.state;
            Object.assign(vm.weapon, st.weapon);
            Object.assign(vm.subweapon, st.subweapon);
            Object.assign(vm.skill, st.skill);
            vm.status_total = shallow(st.status_total);
            vm.attritube = shallow(st.attritube);
            vm.computeattribute = shallow(st.computeattribute);
            vm.gameEquipResult = st.gameEquipResult;
            const aspd = results[0];
            vm.aspdDetail = aspd;
            vm.attritube.ASPD = aspd.finalAspd;
            vm.ComputeCastDelay();
            if (this.damageType === 0) {
                vm.ApplyATKResult(results[1]);
            } else {
                if (st.skill.id === 'WL_CHAINLIGHTNING') {
                    let mn = 0, mx = 0;
                    results.slice(1).forEach(r => { mn += Number(r.Min); mx += Number(r.Max); });
                    Object.assign(vm.computeattribute, results[results.length - 1]);
                    Object.assign(vm.computeattribute, { matk4_min: mn, matk4_max: mx, matk4_avg: (mn + mx) * 0.5, matkmulti_min: mn, matkmulti_max: mx });
                } else {
                    vm.ApplyMATKResult(results[1]);
                }
                vm.computeattribute.matkmulti_DPS = vm.ComputeMATKDPS(vm.computeattribute.matkmulti_min, vm.computeattribute.matkmulti_max);
            }
            const m = vm.currentDamageMetrics();
            const ca = vm.computeattribute, attr = vm.attritube;
            const critical = m.primary && m.primary.kind === 'critexp';
            const normalAvg = Number(ca.SkillDamage_max) > 0
                ? (Number(ca.SkillDamage_min) + Number(ca.SkillDamage_max)) / 2
                : (Number(ca.atkc9_min) + Number(ca.atkc9_max)) / 2;
            return {
                primary: m.primary, dps: m.dps, aspd: aspd.finalAspd,
                castTime: vm.computeattribute.CastTime, delayTime: vm.computeattribute.DelayTime, hitPerSec: vm.computeattribute.HitperSec,
                // 只供搜尋挑候選。保留尚未被零詠唱、獨延或暴擊率上限遮住的面板數值。
                castStat: Number(ca.CastDEXINT) || 0, vctReduction: -Number(attr.EQVCTP || 0),
                fixedReduction: -Number(attr.FCT || 0), fixedPercent: -Number(attr.FCTP || 0),
                gcdReduction: -Number(attr.GCD || 0),
                skillCrit: critical ? vm.SkillCritRateRaw() : undefined,
                critPremium: critical ? (Number(ca.SkillDamageCRI_min) + Number(ca.SkillDamageCRI_max)) / 2 - normalAvg : 0,
                // 條件用：HP 上限、FLEE、HIT、CRI（面板值，已扣敵人 LUK）
                hp: st.mhp, flee: Number(st.attritube.FLEE) || 0, hit: Number(st.attritube.HIT) || 0, cri: Number(st.attritube.CRI) || 0,
            };
        }

        /*
         * 試算多組。回傳與 combos 同順序的 [{ combo, metrics } | { combo, error }]
         * onProgress(done, total) 每算完一批呼叫一次；shouldStop() 回傳 true 時中途停止（已算完的照樣回傳）
         */
        async evaluate(combos, onProgress, shouldStop, onBatch) {
            const out = [];
            try {
                await this.evaluateInto(out, combos, onProgress, shouldStop, onBatch);
            } catch (err) {
                if (!(err instanceof TrialRequestError && shouldStop && shouldStop())) throw err;
            }
            return out;
        }

        async evaluateInto(out, combos, onProgress, shouldStop, onBatch) {
            if (!this.active) throw new Error('trial not started');
            const vm = this.vm, api = vm.apiBaseUrl;
            for (let s = 0; s < combos.length;) {
                if (shouldStop && shouldStop()) break;
                const chunk = combos.slice(s, s + this.opt.equipBatch);
                // 1. 裝備效果（同一批角色資料相同，只差 equips）
                // 角色資料每組相同；手動效果（含詞條）可能每組不同，不同的那組另外帶 equipmentEffects
                let common = null, commonFx = '';
                const fxList = [];
                const equipsList = chunk.map(c => {
                    this.setParts(c);
                    const req = vm.buildGameEquipRequest();
                    if (!common) { common = req; commonFx = JSON.stringify(req.equipmentEffects); }
                    fxList.push(JSON.stringify(req.equipmentEffects) === commonFx ? null : req.equipmentEffects);
                    return req.equips;
                });
                const toCombo = (equips, i) => (fxList[i] ? { equips, equipmentEffects: fxList[i] } : equips);
                const equipBody = (list) => ({ version: common.version, char: common.char, equipmentEffects: common.equipmentEffects, ammo: common.ammo, combos: list });
                const eq = await requestBatch(this, 'equipBatch', api + '/compute-equip-batch',
                    equipsList.map(toCombo), equipBody, shouldStop);
                chunk.length = eq.length;
                // 雙手武器需要移除副手重算，拆批後仍使用原始索引對應詞條。
                const strip = [];
                eq.forEach((r, i) => {
                    const w = r.weapon && r.weapon.right;
                    const type = w && vm.weapontypelist.find(x => x.id === GameEquip.WEAPON_TYPE_BY_NUM[w.weaponType]);
                    if (type && type.isTwohand && equipsList[i].some(e => e.slot === 3)) strip.push(i);
                });
                while (strip.length) {
                    const again = await requestBatch(this, 'equipBatch', api + '/compute-equip-batch', strip,
                        ids => equipBody(ids.map(i => toCombo(equipsList[i].filter(e => e.slot !== 3), i))), shouldStop);
                    strip.splice(0, again.length).forEach((i, k) => {
                        eq[i] = again[k];
                        chunk[i] = Object.assign({}, chunk[i], { 1: null });
                    });
                }
                // 2. 逐組跑計算流程，收集公式輸入
                const runs = chunk.map((c, i) => {
                    try {
                        const run = this.runOne(c, eq[i]);
                        if (!run.aspd || !(run.atk || run.matk)) return { error: '沒有收到公式輸入' };
                        run.items = this.computeItems(run);
                        return run;
                    } catch (e) { return { error: String(e && e.message || e) }; }
                });
                // 3. 同一組的 ASPD 和傷害保持在同一個請求。每次回應立即計分並交給搜尋快取。
                const flat = [];
                runs.forEach((r, i) => { if (!r.error) r.items.forEach(it => flat.push([i, it])); });
                const resultsBy = runs.map(() => []);
                let scored = 0;
                const commit = end => {
                    const offset = out.length;
                    while (scored < end) {
                        const i = scored++, r = runs[i], e = eq[i] || {};
                        const bad = resultsBy[i].find(x => x && x.error);
                        if (r.error || bad) { out.push({ combo: chunk[i], error: r.error || bad.error }); continue; }
                        try {
                            const metrics = this.score(r, resultsBy[i]);
                            const profile = this.opt.damageProfile?.(r, resultsBy[i][1], metrics);
                            out.push({ combo: chunk[i], metrics, profile, fx: { totals: e.totals || {}, targeted: e.targeted || [] } });
                        }
                        catch (err) { out.push({ combo: chunk[i], error: String(err && err.message || err) }); }
                    }
                    if (onBatch) onBatch(out.slice(offset), offset);
                    if (onProgress) onProgress(out.length, combos.length);
                };
                while (flat.length) {
                    const rows = await requestBatch(this, 'computeBatch', api + '/compute-batch', flat,
                        group => ({ items: group.map(x => x[1]) }), shouldStop, n => {
                            while (n > 0 && n < flat.length && flat[n][0] === flat[n - 1][0]) n--;
                            return n;
                        });
                    rows.forEach((r, k) => resultsBy[flat[k][0]].push(r));
                    flat.splice(0, rows.length);
                    commit(flat.length ? flat[0][0] : runs.length);
                }
                if (scored < runs.length) commit(runs.length);
                s += chunk.length;
            }
        }

        // 還原裝備與狀態，換回原本的方法，再正常計算一次（會重新向 Worker 要開始時那組裝備的效果）
        async end() {
            if (!this.active) return;
            const vm = this.vm, b = this.base;
            this.setParts({});
            vm.equipspartlist.forEach((p, pi) => { if (p && (b.items[pi] || p.gameItem)) p.gameItem = b.items[pi] ? itemOnly(b.items[pi]) : emptyItem(); });
            vm.equipspartlist.forEach((p, pi) => this.restoreAffix(pi));
            for (const k of OVERRIDE) vm[k] = this.orig[k];
            if (this.opt.fullHpSp) {
                vm.trialFullHpSp = false;
                vm.status.HP = this.hpsp.HP;
                vm.status.SP = this.hpsp.SP;
            }
            this.active = false;
            activeTrials--;
            Object.assign(vm.weapon, b.weapon);
            Object.assign(vm.subweapon, b.subweapon);
            Object.assign(vm.skill, b.skill);
            vm.gameEquipResult = b.gameEquipResult;
            vm.gameEquipEffectList = b.gameEquipEffectList;
            vm.aspdDetail = b.aspdDetail;
            vm.attritube = shallow(b.attritube);
            vm.status_total = shallow(b.status_total);
            vm.computeattribute = shallow(b.computeattribute);
            vm.lastGameWeaponSig = b.lastGameWeaponSig;
            vm.gameWeaponHands = b.gameWeaponHands;
            vm.lastGameEquipSig = ''; // 強制重新要一次（結果應與開始時相同）
            vm.CombineEquipsAttribute();
            vm.ChangeWeapon(); // 內含 onOption
            if (vm.waitGameEquipSettled) await vm.waitGameEquipSettled();
            // 傷害／ASPD 請求有 300ms debounce，等它們回來再結束（最多約 8 秒）
            await sleep(400);
            for (let i = 0; i < 80 && vm.anyDamageApiLoading; i++) await sleep(100);
        }
    }

    // begin → evaluate → end 一次做完；同一時間只跑一個（後來的排隊）
    let queue = Promise.resolve();
    function run(vm, combos, onProgress) {
        const job = queue.then(async () => {
            const trial = new Trial(vm);
            trial.begin();
            try { return await trial.evaluate(combos, onProgress); }
            finally { await trial.end(); }
        });
        queue = job.catch(() => {});
        return job;
    }
    let running = 0;
    function track(p) { running++; return p.finally(() => { running--; }); }

    global.EquipTrial = {
        Trial, TrialRequestError, SUPPORTED_DAMAGE_TYPES, emptyItem, cloneItem, itemOnly, affixIndexOf, writeAffix, readAffix, postJSON,
        run: (vm, combos, onProgress) => track(run(vm, combos, onProgress)),
        get busy() { return running > 0 || activeTrials > 0; },
    };
})(window);
