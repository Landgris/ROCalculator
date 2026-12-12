// buildSkillContext 改寫用的前端對照測試（開發用，網頁本身不會跑）。
//
//   node tools/golden/skill_context.mjs record   → 記錄目前版本的結果當基準（改寫前跑一次）
//   node tools/golden/skill_context.mjs compare  → 跟基準逐欄位比對（改寫後跑）
//   node tools/golden/skill_context.mjs context  → 用 buildSkillContext（沙盒試算）算每一招，跟基準比對「送 Worker 前」的欄位，
//                                                  並確認試算完主畫面狀態沒有被改到
//
// 需要：本機網頁 http://localhost:8994（npx http-server -p 8994 -s -c-1）+ 本機 Worker http://localhost:8787（wrangler dev）。
// playwright 不在專案依賴裡：PLAYWRIGHT_DIR 指到裝有 playwright 的 node_modules 所在資料夾（預設用目前資料夾）。
// 其他選項：VERSIONS=standard 或 zero 只跑一個版本；HEADED=1 開瀏覽器視窗；第二個參數只跑某職業（例：record RK）。
//
// 固定一套「盡量觸發所有依技能判斷的條件」的配置：手動裝備效果（各種增傷、指定技能增傷 / 獨延）、輔助技能全開，
// 每個職業的每個內建技能都載入一次，記錄跟技能有關的所有結果（技能增傷、SpecialATK/MATK、屬性、倍率、獨延、
// 詠唱延遲、每秒次數、暴擊率、送 Worker 的輸入、最後傷害）。標準版、Zero 各跑一輪。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out');
const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || process.cwd(), 'noop.js'));
const { chromium } = require('playwright');

const MODE = process.argv[2] || 'compare';
const ONLY = process.argv[3] || ''; // 只跑某個職業（除錯用），例：RK
const BASE = process.env.CALC_URL || 'http://localhost:8994/index.html';

// 在頁面裡執行：設定固定配置、逐技能記錄
async function runVersion(browser, zero) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { const t = m.text(); if (t.startsWith('[golden]')) console.log(t); });
    await page.goto(BASE + (zero ? '?zero' : ''));
    await page.waitForFunction(() => window.evue && window.evue.DefaultDB_Skill.length > 0 && window.evue.classlist.length > 0, null, { timeout: 60000 });
    await page.waitForTimeout(3000);
    const result = await page.evaluate(async ([only, mode]) => {
        const v = window.evue;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        // 等所有 Worker 請求結束、且連續 600ms 沒有新的請求
        const idle = async () => {
            await sleep(400);
            let quiet = 0;
            for (let i = 0; i < 300 && quiet < 6; i++) {
                const busy = Object.values(v.apiLoading).some(Boolean);
                quiet = busy ? 0 : quiet + 1;
                await sleep(100);
            }
        };
        const clone = o => JSON.parse(JSON.stringify(o === undefined ? null : o));
        Object.keys(v.UIPanel).forEach(k => { if (/Dialog$/.test(k)) v.UIPanel[k] = false; });
        v.settings.gameItem = false;
        await sleep(300);

        const et = id => v.effecttypelist.find(x => x.id === id);
        const effects = [
            ['Atk', 55], ['Matk', 66], ['AtkPercent', 11], ['MatkPercent', 12], ['RaceAtkPercent', 15], ['RaceMatkPercent', 14],
            ['SizeAtkPercent', 13], ['SizeMatkPercent', 12], ['ElementalAtkPercent', 9], ['ElementalMatkPercent', 8],
            ['ElementalMagicPercent', 7], ['LevelAtkPercent', 6], ['LevelMatkPercent', 5], ['ElementDamageDealtIncreasedPercent', 10],
            ['RangedDamagePercent', 12], ['MeleeDamagePercent', 9], ['CriDamagePercent', 15], ['Cri', 30], ['HitAtkDamagePercent', 4],
            ['SkillDamagePercent', 20], ['CDTime', 0.3], ['VariableCastPercent', 20], ['FixedCastPercent', 30], ['AspdPercent', 10],
            ['BypassDEFPercent', 25], ['BypassMDEFPercent', 25], ['BypassRESPercent', 20], ['BypassMRESPercent', 20], ['PATK', 20], ['SMATK', 20],
        ].filter(([id]) => et(id));

        const out = {};
        const classes = v.classlist.map(c => c.id).filter(id => !only || id === only);
        for (const classid of classes) {
            console.log('[golden] ' + (v.isZeroMode ? 'Zero' : '標準版') + ' ' + classid + '（' + (classes.indexOf(classid) + 1) + '/' + classes.length + '）');
            v.status.classid = classid;
            v.onChangeClass();
            await sleep(300);
            Object.assign(v.status, { Level: v.isZeroMode ? 200 : 250, JOBLevel: 60, STR: 120, AGI: 110, VIT: 90, INT: 120, DEX: 120, LUK: 80,
                POW: 50, STA: 30, WIS: 30, SPL: 50, CON: 30, CRT: 40 });
            v.weapon.type = v.weapontypelist.find(x => x.id === 'OneHandedSwords');
            v.weapon.level = v.weaponlevellist.find(x => x.id === 4);
            v.weapon.ATK = 210; v.weapon.MATK = 160; v.weapon.refinelevel = 10;
            v.onChangeRefineLevel();
            // 手動裝備效果（頭飾），另外加一個指定技能的增傷 / 獨延（目前職業第一個技能）
            const head = v.equipspartlist[2];
            head.effectlist = effects.map(([id, n]) => ({ Enable: true, EffectType: et(id), EffectNumber: n, targetId: '' }));
            const firstSkill = v.StoreDB_JobMapedSkill[0] && v.StoreDB_JobMapedSkill[0].skill.id;
            if (firstSkill) {
                head.effectlist.push({ Enable: true, EffectType: et('SkillDamagePercent'), EffectNumber: 35, targetId: firstSkill });
                if (et('CDTime')) head.effectlist.push({ Enable: true, EffectType: et('CDTime'), EffectNumber: 0.2, targetId: firstSkill });
            }
            // 輔助技能全開（盡量觸發依技能判斷的條件）
            v.DefaultDB_SupportSkill.forEach(x => { if (x && x.skill) x.skill.active = true; });
            v.CombineEquipsAttribute();
            v.onOption();
            await idle();

            if (mode === 'context') {
                // 沙盒試算：主技能維持目前這招，其他每一招（含自己）都用 buildSkillContext 算
                const mainSig = () => JSON.stringify([v.skill, v.option, v.skilloption, v.attritube, v.computeattribute, v.status, v.status_total,
                    v.status_add, v.status_job, v.supportSkillEffects, v.supportEffectDetails, v.JobMapedSkillId]);
                const before = mainSig();
                for (const item of v.StoreDB_JobMapedSkill.slice()) {
                    const s = item.skill;
                    if (v.isCustomSkill(s)) continue;
                    const c = v.buildSkillContext(s);
                    // 跟 record 一樣用 JSON 正規化（NaN → null），不然 NaN 跟基準裡的 null 會被當成不同
                    out[classid + '|' + s.id] = clone({ skill: c.skill, option: c.option, skilloption: c.skilloption, attritube: c.attritube,
                        computeattribute: c.computeattribute, supportSkillEffects: c.supportSkillEffects, critRate: c.critRate,
                        atkInput: c.atkInput, matkInput: c.matkInput });
                }
                const after = mainSig();
                out['__main__|' + classid] = before === after ? 'unchanged' : 'CHANGED';
                await sleep(50);
                continue;
            }
            for (const item of v.StoreDB_JobMapedSkill.slice()) {
                const s = item.skill;
                if (v.isCustomSkill(s)) continue;
                v.JobMapedSkillId = v.skillKey(s);
                v.onLoadJobMapSkill();
                await idle();
                const ca = clone(v.computeattribute);
                const snap = {
                    skill: clone(v.skill),
                    option: clone(v.option),
                    skilloption: clone(v.skilloption),
                    attritube: clone(v.attritube),
                    computeattribute: ca,
                    supportSkillEffects: clone(v.supportSkillEffects),
                    critRate: v.SkillCritRate(),
                    atkInput: [0, 3, 4, 6].includes(Number(v.skill.DamageTypeIdx)) ? clone(v.BuildComputeATKInput()) : null,
                    matkInput: [1, 4, 6].includes(Number(v.skill.DamageTypeIdx)) ? clone(v.BuildComputeMATKInput()) : null,
                };
                out[classid + '|' + s.id] = snap;
            }
        }
        return out;
    }, [ONLY, MODE]);
    await page.close();
    return { result, errors };
}

// 逐欄位比對，列出不同的路徑
function diff(a, b, p, outList) {
    if (outList.length > 40) return;
    if (a === b) return;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
        if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return;
        outList.push(`${p}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
        return;
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diff(a[k], b[k], p + '.' + k, outList);
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    // HEADED=1：開真的瀏覽器視窗，可以看到它逐一切換技能
    const browser = await chromium.launch({ headless: !process.env.HEADED });
    const t0 = Date.now();
    let failed = 0, total = 0;
    // VERSIONS=standard / zero 只跑其中一個版本（預設兩個都跑）
    const versions = (process.env.VERSIONS || 'standard,zero').split(',').map(x => x.trim() === 'zero');
    for (const zero of versions) {
        const tag = zero ? 'zero' : 'standard';
        const file = path.join(OUT, `skill_context.${tag}${ONLY ? '.' + ONLY : ''}.json`);
        const { result, errors } = await runVersion(browser, zero);
        const n = Object.keys(result).length;
        total += n;
        if (errors.length) console.log(`[${tag}] 頁面錯誤：`, errors.slice(0, 5));
        if (MODE === 'record') {
            // 自我檢查：Worker 沒回應時 ASPD / 傷害會是 0，這種基準不能用，不寫檔
            const broken = Object.entries(result).filter(([, x]) => !x.attritube || !Number(x.attritube.ASPD)
                || !(Number(x.computeattribute.SkillDamage_max) || Number(x.computeattribute.matkmulti_max) || [2, 3, 4, 5].includes(Number(x.skill.DamageTypeIdx))));
            if (broken.length) {
                console.log(`[${tag}] ✗ ${broken.length} 個技能的 ASPD 或傷害是 0（Worker 可能沒回應或被限流），不寫入基準。例：${broken.slice(0, 5).map(([k]) => k).join(', ')}`);
                failed += broken.length;
                continue;
            }
            fs.writeFileSync(file, JSON.stringify(result));
            console.log(`[${tag}] 已記錄 ${n} 個技能 → ${path.relative(process.cwd(), file)}`);
            continue;
        }
        if (!fs.existsSync(file)) { console.log(`[${tag}] 沒有基準檔，先跑 record`); failed++; continue; }
        const golden = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (MODE === 'context') {
            // 沙盒不送 Worker：只比「送 Worker 前」就決定好的欄位；computeattribute 只比詠唱 / 延遲 / 次數 / 特殊加值這些
            const CA = ['CastTime', 'DelayTime', 'HitperSec', 'AspdDelay', 'sizefix', 'SpecialRLHand', 'SpecialINSIGNIAENEMYMATK', 'SpecialATKFront', 'TransSTR',
                ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map(i => 'SpecialATK' + i), 'SpecialMATK1', 'SpecialMATK2', 'SpecialMATK3'];
            // 龍息(2) / 獵鷹(5)：Worker 回傳後才把 option.SkillPercent ×100 換成畫面顯示格式，沙盒停在送 Worker 前拿到的是原始倍率，這個欄位不比
            const proj = (x) => {
                if (!x || typeof x !== 'object') return x;
                const o = { ...x, computeattribute: Object.fromEntries(CA.map(k => [k, x.computeattribute ? x.computeattribute[k] : undefined])) };
                if (o.skill && [2, 5].includes(Number(o.skill.DamageTypeIdx)) && o.option) o.option = { ...o.option, SkillPercent: '(略過)' };
                return o;
            };
            for (const k of Object.keys(result)) {
                if (k.startsWith('__main__|')) { if (result[k] !== 'unchanged') { console.log('✗ 主畫面狀態被改到：' + k); failed++; } delete result[k]; continue; }
                result[k] = proj(result[k]);
            }
            for (const k of Object.keys(golden)) golden[k] = proj(golden[k]);
        }
        const keys = new Set([...Object.keys(golden), ...Object.keys(result)]);
        let bad = 0;
        for (const k of keys) {
            const d = [];
            diff(golden[k], result[k], k, d);
            if (d.length) { bad++; if (bad <= 15) console.log(`✗ [${tag}] ${k}\n    ` + d.slice(0, 8).join('\n    ')); }
        }
        failed += bad;
        console.log(`[${tag}] ${keys.size} 個技能，${bad} 個不同`);
    }
    await browser.close();
    console.log(`${MODE} 完成：共 ${total} 個技能，耗時 ${Math.round((Date.now() - t0) / 1000)} 秒` + (MODE !== 'record' ? `，${failed ? failed + ' 個不同' : '全部相同'}` : ''));
    process.exit(failed ? 1 : 0);
})();
