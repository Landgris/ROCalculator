/*
 * 技能比較（技能欄的卡片）：同一套配置下最多比較 4 招，每招顯示技能傷害（平均）與技能 DPS。
 *
 * 每招用 app.buildSkillContext(skill)（沙盒試算，見 index.html）組出送 Worker 的輸入，4 招合成一次 /compute-batch。
 * 傷害 / DPS 的算法跟主畫面相同：物理用 NormalAttackExpect / ComputeATKDPS（會暴擊的技能依暴擊率加權），
 * 魔法用平均 × 每秒次數（魔力拳另乘二刀與 50% 觸發率；連鎖閃電 4 次合計，同主畫面）。
 * 龍息 / 獵鷹：每下傷害 × 每秒次數；混合：同魔法；陷阱：平均（主畫面陷阱沒有 DPS，這裡也不顯示）。
 * 支援全部類型，物理+魔法(6) 除外（它是普攻觸發，沒有「技能傷害」）。主畫面重算完（onOption）約 0.8 秒後才更新；請求內容沒變就不重送。
 * 選了哪些招依職業記在 localStorage 'StoreDB_SkillCompare' { classid: [skillKey...] }。
 */
(function () {
    'use strict';

    const MAX = 4;
    const STORE = 'StoreDB_SkillCompare';
    const fmt = (v) => (v == null || !isFinite(v) ? '-' : Math.round(v).toLocaleString('en-US'));

    Vue.component('skill-compare', {
        props: { app: { type: Object, required: true } },
        data() {
            return { keys: [], results: {}, loading: false, error: '', lastSig: '' };
        },
        computed: {
            t() { return this.app.t; },
            classid() { return this.app.status.classid; },
            // 可以比較的技能：目前職業清單（含 ★ 自訂）裡的技能（物理+魔法 6 是普攻觸發，不列）
            options() {
                return (this.app.StoreDB_JobMapedSkill || [])
                    .filter(x => x && x.skill && [0, 1, 2, 3, 4, 5].includes(Number(x.skill.DamageTypeIdx)))
                    .map(x => ({ key: this.app.skillKey(x.skill), label: this.app.skillOptionLabel(x.skill) + ' Lv' + x.skill.level, skill: x.skill }));
            },
            rows() {
                return this.keys.map((key, i) => ({ i, key, opt: this.options.find(o => o.key === key) || null, r: this.results[key] || null }));
            },
        },
        watch: {
            classid: { immediate: true, handler() { this.loadKeys(); this.schedule(); } },
        },
        methods: {
            loadKeys() {
                try {
                    const all = JSON.parse(localStorage.getItem(STORE) || '{}');
                    this.keys = Array.isArray(all[this.classid]) ? all[this.classid].slice(0, MAX) : [];
                } catch (e) { this.keys = []; }
                this.results = {};
                this.lastSig = '';
            },
            saveKeys() {
                try {
                    const all = JSON.parse(localStorage.getItem(STORE) || '{}');
                    all[this.classid] = this.keys.filter(Boolean);
                    localStorage.setItem(STORE, JSON.stringify(all));
                } catch (e) { /* localStorage 不能用就不記 */ }
            },
            addRow() {
                if (this.keys.length >= MAX) return;
                const used = new Set(this.keys);
                const next = this.options.find(o => !used.has(o.key));
                this.keys.push(next ? next.key : '');
                this.saveKeys();
                this.schedule(0);
            },
            removeRow(i) { this.keys.splice(i, 1); this.saveKeys(); },
            onPick(i, key) { this.$set(this.keys, i, key); this.saveKeys(); this.schedule(0); },
            // 主畫面每次 onOption 都會呼叫；等主畫面的 Worker 請求都回來、畫面穩定後才算
            schedule(delay) {
                clearTimeout(this._timer);
                if (!this.keys.some(Boolean)) return;
                this._timer = setTimeout(() => {
                    // 主畫面請求還沒回來、或裝備試算（試穿 / 自動配裝）進行中：畫面上是暫時的狀態，晚點再算
                    if (Object.values(this.app.apiLoading).some(Boolean) || (window.EquipTrial && EquipTrial.busy)) { this.schedule(400); return; }
                    this.refresh();
                }, delay == null ? 800 : delay);
            },
            async refresh() {
                const app = this.app;
                const items = [], plan = [];
                for (const key of this.keys) {
                    const opt = this.options.find(o => o.key === key);
                    if (!opt) continue;
                    const ctx = app.buildSkillContext(opt.skill);
                    const p = { key, ctx, from: items.length, count: 0 };
                    if (ctx.damageType === 0 && ctx.atkInput) {
                        items.push({ kind: 'atk', input: ctx.atkInput }); p.count = 1;
                    } else if (ctx.damageType === 1 && ctx.matkInput) {
                        const chain = app.normalizeSkillId(ctx.skill.id) === 'WL_CHAINLIGHTNING';
                        for (let n = 0; n < (chain ? 4 : 1); n++) items.push({ kind: 'matk', input: Object.assign({}, ctx.matkInput, { mflag: -n * 100 }) });
                        p.count = chain ? 4 : 1;
                    } else if (ctx.miscInput) {
                        items.push({ kind: ctx.miscInput.kind, input: ctx.miscInput.input }); p.count = 1;
                    }
                    plan.push(p);
                }
                if (!items.length) { this.results = {}; return; }
                const sig = JSON.stringify(items);
                if (sig === this.lastSig) return;
                this.loading = true;
                this.error = '';
                try {
                    const res = await fetch(app.apiBaseUrl + '/compute-batch', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
                    });
                    const json = await res.json();
                    if (!res.ok || json.error) throw new Error(json.error || ('HTTP ' + res.status));
                    const out = {};
                    plan.forEach(p => { out[p.key] = this.summarize(p.ctx, json.results.slice(p.from, p.from + p.count)); });
                    this.results = out;
                    this.lastSig = sig;
                } catch (e) {
                    console.warn('[skill-compare]', e);
                    this.error = this.t('ui.panel.apierror', '連線失敗，請稍後再試');
                } finally {
                    this.loading = false;
                }
            },
            // Worker 結果 → { dmg, dps }，算法同主畫面
            summarize(ctx, rs) {
                const app = this.app;
                if (!rs.length || rs.some(r => !r || r.error)) return { dmg: null, dps: null };
                if (ctx.damageType === 0) {
                    const r = rs[0];
                    const crit = !!(ctx.skill && ctx.skill.critical); // buildSkillContext 回傳的是 skill.critical（依武器算好的旗標）
                    const cmin = crit ? r.SkillDamageCRI_min : r.SkillDamage_min, cmax = crit ? r.SkillDamageCRI_max : r.SkillDamage_max;
                    const dmg = crit ? app.NormalAttackExpect(r.SkillDamage_min, r.SkillDamage_max, cmin, cmax, ctx.critRate)
                        : Math.floor((r.SkillDamage_min + r.SkillDamage_max) / 2);
                    const dps = app.ComputeATKDPS(r.SkillDamage_min, r.SkillDamage_max, cmin, cmax, null, ctx.hitPerSec, ctx.critRate);
                    return { dmg, dps };
                }
                const perSec = v => Math.floor(v * ctx.hitPerSec * 100) / 100;
                if (ctx.damageType === 2 || ctx.damageType === 5) {
                    const dmg = Number(ctx.damageType === 2 ? rs[0].DragonBreathDMG : rs[0].FalconDMG);
                    return { dmg, dps: perSec(dmg) };
                }
                if (ctx.damageType === 3) return { dmg: Math.floor((Number(rs[0].TrapDMG_min) + Number(rs[0].TrapDMG_max)) / 2), dps: null };
                const min = rs.reduce((s, r) => s + Number(r.Min), 0), max = rs.reduce((s, r) => s + Number(r.Max), 0);
                let per = Math.floor((min + max) / 2);
                const dmg = per;
                if (app.normalizeSkillId(ctx.skill.id) === 'SO_SPELLFIST') per = per * app.ApplyDoubleAttackInfo() * 0.5; // 二刀、50% 觸發
                const dps = Math.floor(per * ctx.hitPerSec * 100) / 100;
                return { dmg, dps };
            },
            fmt,
        },
        template: `
<div class="skill-compare dmg-trace">
  <div class="dmg-trace-sec skill-compare-head">
    <span>{{ t('ui.skillcmp.title', '技能比較') }}</span>
    <i v-if="loading" class="el-icon-loading"></i>
  </div>
  <div v-if="rows.length" class="skill-compare-row skill-compare-cols">
    <span class="sc-name"></span><span class="sc-val">{{ t('ui.skillcmp.dmg', '技能傷害') }}</span><span class="sc-val">DPS</span><span class="sc-x"></span>
  </div>
  <div v-for="row in rows" :key="row.i + '-' + row.key" class="skill-compare-row">
    <span class="sc-name">
      <el-select :value="row.key" size="mini" filterable style="width:100%" @change="v => onPick(row.i, v)"
          popper-append-to-body :popper-options="{ placement: 'auto' }">
        <el-option v-for="o in options" :key="o.key" :label="o.label" :value="o.key"></el-option>
      </el-select>
    </span>
    <span class="sc-val">{{ row.r ? fmt(row.r.dmg) : '-' }}</span>
    <span class="sc-val">{{ row.r ? fmt(row.r.dps) : '-' }}</span>
    <span class="sc-x"><i class="el-icon-close" @click="removeRow(row.i)"></i></span>
  </div>
  <div v-if="error" class="skill-compare-err">{{ error }}</div>
  <div class="skill-compare-foot">
    <el-button v-if="keys.length < 4" size="mini" icon="el-icon-plus" @click="addRow">{{ t('ui.skillcmp.add', '加入比較') }}</el-button>
    <span class="skill-compare-note">{{ t('ui.skillcmp.note', '最多 4 招') }}</span>
  </div>
</div>`,
    });
})();
