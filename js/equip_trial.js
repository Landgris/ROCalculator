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
        vm.equipspartlist[ai].effectlist = (affix || []).filter(Boolean).map(o => ({
            EffectType: vm.effecttypelist.find(x => x.id === o.id) || { id: o.id, label: o.id },
            EffectNumber: o.value, targetId: o.targetId || null, Enable: !o.off, // 鎖住保留的那條如果原本停用，維持停用
        }));
    }
    // 「詞條」欄目前的效果 → 詞條列（停用的也算在位置上，維持第幾條的對應）
    function readAffix(vm, pi) {
        const ai = affixIndexOf(vm, pi);
        const list = ai > -1 && vm.equipspartlist[ai] ? vm.equipspartlist[ai].effectlist || [] : [];
        return list.map(e => (e && e.EffectType ? { id: e.EffectType.id, targetId: e.targetId || null, value: Number(e.EffectNumber) || 0, off: e.Enable === false } : null));
    }
    const shallow = (o) => Object.assign({}, o);

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // 429（請求太頻繁）時等一下再試，最多等約 1 分鐘。
    // 連線失敗（瀏覽器的「Failed to fetch」：網路斷線、伺服器暫時沒回應、Worker 出錯沒帶 CORS…）重試 3 次，還是不行才報錯
    async function postJSON(url, body) {
        let netFail = 0;
        for (let attempt = 0; ; attempt++) {
            let res;
            try {
                res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            } catch (e) {
                if (++netFail <= 3) { await sleep(2000 * netFail); continue; }
                throw new Error('無法連線到計算伺服器，請檢查網路後再試（' + (e && e.message || e) + '）');
            }
            if (res.status === 429 && attempt < 6) { await sleep(10000); continue; }
            const json = await res.json();
            if (!res.ok || json.error) throw new Error(json.error || ('HTTP ' + res.status));
            return json;
        }
    }

    class Trial {
        constructor(vm, opt) {
            this.vm = vm;
            this.opt = Object.assign({ equipBatch: EQUIP_BATCH, computeBatch: COMPUTE_BATCH, fullHpSp: true }, opt || {}); // 試穿、貢獻度、自動配裝都當 HP/SP 全滿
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
            return {
                primary: m.primary, dps: m.dps, aspd: aspd.finalAspd,
                castTime: vm.computeattribute.CastTime, delayTime: vm.computeattribute.DelayTime, hitPerSec: vm.computeattribute.HitperSec,
                // 條件用：HP 上限、FLEE、HIT、CRI（面板值，已扣敵人 LUK）
                hp: st.mhp, flee: Number(st.attritube.FLEE) || 0, hit: Number(st.attritube.HIT) || 0, cri: Number(st.attritube.CRI) || 0,
            };
        }

        /*
         * 試算多組。回傳與 combos 同順序的 [{ combo, metrics } | { combo, error }]
         * onProgress(done, total) 每算完一批呼叫一次；shouldStop() 回傳 true 時中途停止（已算完的照樣回傳）
         */
        async evaluate(combos, onProgress, shouldStop) {
            if (!this.active) throw new Error('trial not started');
            const vm = this.vm, api = vm.apiBaseUrl;
            const out = [];
            for (let s = 0; s < combos.length; s += this.opt.equipBatch) {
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
                const eq = await postJSON(api + '/compute-equip-batch', equipBody(equipsList.map(toCombo)));
                // 主手是雙手武器時，畫面會把副手當成被佔用而不計算（isTwoHandOccupied 看武器類型）。
                // 試算送出請求時武器類型還是上一組的，所以這裡依 Worker 回傳的武器類型拿掉副手重算，跟畫面一致
                const strip = [];
                eq.results.forEach((r, i) => {
                    const w = r.weapon && r.weapon.right;
                    const type = w && vm.weapontypelist.find(x => x.id === GameEquip.WEAPON_TYPE_BY_NUM[w.weaponType]);
                    if (type && type.isTwohand && equipsList[i].some(e => e.slot === 3)) strip.push(i);
                });
                if (strip.length) {
                    const again = await postJSON(api + '/compute-equip-batch', equipBody(strip.map(i => toCombo(equipsList[i].filter(e => e.slot !== 3), i))));
                    strip.forEach((i, k) => { eq.results[i] = again.results[k]; chunk[i] = Object.assign({}, chunk[i], { 1: null }); });
                }
                // 2. 逐組跑計算流程，收集公式輸入
                const runs = chunk.map((c, i) => {
                    try {
                        const run = this.runOne(c, eq.results[i]);
                        if (!run.aspd || !(run.atk || run.matk)) return { error: '沒有收到公式輸入' };
                        run.items = this.computeItems(run);
                        return run;
                    } catch (e) { return { error: String(e && e.message || e) }; }
                });
                // 3. 批次算傷害＋ASPD（不能拆開同一組的項目）
                const flat = [];
                runs.forEach((r, i) => { if (!r.error) r.items.forEach(it => flat.push([i, it])); });
                const resultsBy = runs.map(() => []);
                let start = 0;
                while (start < flat.length) {
                    let end = Math.min(flat.length, start + this.opt.computeBatch);
                    while (end < flat.length && flat[end][0] === flat[end - 1][0]) end--;
                    const res = await postJSON(api + '/compute-batch', { items: flat.slice(start, end).map(x => x[1]) });
                    res.results.forEach((r, k) => resultsBy[flat[start + k][0]].push(r));
                    start = end;
                }
                // 4. 計分
                runs.forEach((r, i) => {
                    if (r.error) { out.push({ combo: chunk[i], error: r.error }); return; }
                    const bad = resultsBy[i].find(x => x && x.error);
                    if (bad) { out.push({ combo: chunk[i], error: bad.error }); return; }
                    const e = eq.results[i] || {};
                    try { out.push({ combo: chunk[i], metrics: this.score(r, resultsBy[i]), fx: { totals: e.totals || {}, targeted: e.targeted || [] } }); }
                    catch (err) { out.push({ combo: chunk[i], error: String(err && err.message || err) }); }
                });
                if (onProgress) onProgress(Math.min(s + chunk.length, combos.length), combos.length);
            }
            return out;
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
        Trial, SUPPORTED_DAMAGE_TYPES, emptyItem, cloneItem, itemOnly, affixIndexOf, writeAffix, readAffix, postJSON,
        run: (vm, combos, onProgress) => track(run(vm, combos, onProgress)),
        get busy() { return running > 0 || activeTrials > 0; },
    };
})(window);
