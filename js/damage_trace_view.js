/*
 * 計算過程分段檢視：顯示 Worker 傷害公式回傳的 trace（worker/src/damage-trace.js）。
 *   trace = { steps: [{ section, key, label, op, arg, before:[min,max], after:[min,max] }], hits }
 * 每一步一列「乘區名稱 · 運算 · 結果 min~max」，依 section 分段；數值沒變的乘區（例如增傷 0%）預設收起。
 * 步驟名稱用 t('ui.dmgstep.<key>', Worker 給的中文)，分段名稱用 t('ui.dmgsec.<section>')。
 * MATK 先用（2026-12-12），ATK 改成管線寫法後共用同一個元件。
 */
(function () {
    'use strict';

    const SECTION_LABEL = {
        base: '基礎', bonus: '增傷', resist: '敵方抗性', skill: '技能倍率', defense: '敵方防禦',
        final: '最終加成', reduce: '敵方減傷', hits: '傷害次數',
        weapon: '武器ATK', elemental: '屬性倍率', status: '素質ATK / P.ATK / 修練', final1: '暴擊 / HIT / 遠近傷',
        final2: '耐性減少 / 技能增傷', crit: '暴擊傷害', final3: '特殊增傷',
    };

    // 本身就是倍率的乘區（技能倍率、屬性倍率…）顯示成「4070%」；其他 × 倍率顯示成增減「+12% / −37.98%」，跟遊戲說明的寫法一樣
    const RATE_KEYS = new Set(['skillpercent', 'elemental', 'spellfist', 'spiralpierce']);
    const pct2 = (v) => String(Math.round(v * 100) / 100);

    const num = (v) => {
        const n = Number(v);
        if (!isFinite(n)) return String(v);
        return Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Math.round(n * 10000) / 10000);
    };

    Vue.component('damage-trace-view', {
        props: {
            trace: { type: Object, default: null },
            t: { type: Function, required: true },
            // 乘區來源：key → [{ key, label, value, unit, items: [{ source, value }] }]（裝備 / 輔助技能各給多少）
            sources: { type: Function, default: null },
            // 'full'：每個乘區一列、含每一步的傷害（計算過程對話框）；'summary'：逐項列出有作用的 % 加成，不顯示傷害（面板上）
            mode: { type: String, default: 'full' },
            title: { type: String, default: '' },
            // true：一開始就展開數值為 0 的乘區（計算過程對話框用）
            showAll: { type: Boolean, default: false },
        },
        data() { return { showNoop: this.showAll, open: {} }; },
        computed: {
            // 整合模式：逐項列出有作用的 % 加成（種族、階級、爆傷、遠近傷、技傷、技能倍率…），不顯示傷害數值。
            // 武器ATK、素質ATK、軟DEF 這類固定加減值不列；後ATK% 分支顯示成「ATK% +15%」
            summaryRows() {
                const rows = [];
                this.steps.forEach((s, i) => {
                    if (this.isNoop(s)) return;
                    let value = '';
                    if (s.op === 'merge') {
                        const c = (s.children || []).find(x => x.key === 'atkp');
                        if (!c || !Number(c.arg)) return;
                        rows.push({ key: 'm' + i, label: this.stepLabel(c), value: '+' + num(c.arg) + '%' });
                        return;
                    }
                    if (s.op === 'pct' || s.op === 'mul' || s.op === 'floorMul') value = this.opText(s);
                    else if (s.op === 'custom' && (s.key === 'sizefix' || RATE_KEYS.has(s.key))) value = this.opText(s);
                    else return; // set / add / sub / 分段傷害
                    rows.push({ key: 's' + i, label: this.stepLabel(s), value });
                });
                return rows;
            },
            steps() { return (this.trace && this.trace.steps) || []; },
            noopCount() { return this.steps.filter(this.isNoop).length; },
            // [{ section, label, rows: [step] }]
            groups() {
                const out = [];
                this.steps.forEach((s, i) => {
                    if (!this.showNoop && this.isNoop(s)) return;
                    let g = out[out.length - 1];
                    if (!g || g.section !== s.section) {
                        g = { section: s.section, rows: [] };
                        out.push(g);
                    }
                    g.rows.push(Object.assign({ idx: i }, s));
                });
                return out;
            },
        },
        methods: {
            srcOf(s) { return this.sources ? (this.sources(s.key) || []) : []; },
            toggle(s) { this.$set(this.open, s.key, !this.open[s.key]); },
            isNoop(s) { return s.op !== 'set' && s.before[0] === s.after[0] && s.before[1] === s.after[1]; },
            sectionLabel(sec) { return this.t('ui.dmgsec.' + sec, SECTION_LABEL[sec] || sec); },
            stepLabel(s) { return this.t('ui.dmgstep.' + s.key, s.label); },
            // 運算的顯示：+23% / ×0.94 / +155 / −81 / ÷3
            opText(s) {
                const a = s.arg;
                const pair = (f) => (Array.isArray(a) ? (a[0] === a[1] ? f(a[0]) : f(a[0]) + ' / ' + f(a[1])) : f(a));
                switch (s.op) {
                    case 'set': return '';
                    case 'pct': return pair(v => (Number(v) >= 0 ? '+' : '') + num(v) + '%');
                    case 'mul':
                    case 'floorMul':
                        if (RATE_KEYS.has(s.key)) return pair(v => pct2(Number(v) * 100) + '%');
                        return pair(v => { const d = (Number(v) - 1) * 100; return (d >= 0 ? '+' : '−') + pct2(Math.abs(d)) + '%'; });
                    case 'add': return pair(v => '+' + num(v));
                    case 'sub': return pair(v => '−' + num(v));
                    case 'merge': return pair(v => '+' + num(v));
                    case 'custom':
                        if (s.key === 'splithit') return '÷' + num(a);
                        if (s.key === 'atkp') return '×' + num(a) + '%';
                        if (typeof a === 'string') return a;
                        if (s.key === 'refine') return pair(v => '+' + num(v));
                        if (s.key === 'mixavg') return pair(v => '(+' + num(v) + ') ÷ 2'); // 混合：MATK 跟 ATK 平均
                        if (s.key === 'trapvariance') return '×' + num(a) + ' (max)';
                        if (RATE_KEYS.has(s.key) || s.key === 'sizefix') return pair(v => pct2(Number(v) * 100) + '%');
                        return '';
                    default: return '';
                }
            },
            range(s) {
                const [a, b] = s.after;
                return a === b ? num(a) : num(a) + ' ~ ' + num(b);
            },
        },
        template: `
<div v-if="mode === 'summary'" class="dmg-trace dmg-trace-summary">
  <div class="dmg-trace-sec">{{ title || t('ui.dmgtrace.summary', '各乘區整合') }}</div>
  <div v-for="r in summaryRows" :key="r.key" class="dmg-trace-row">
    <span class="dmg-trace-label">{{ r.label }}</span>
    <span class="dmg-trace-sumval">{{ r.value }}</span>
  </div>
  <div v-if="!summaryRows.length" class="dmg-trace-row dmg-trace-noop"><span class="dmg-trace-label">{{ t('ui.skill.bonus.none', '無') }}</span></div>
</div>
<div v-else class="dmg-trace">
  <template v-for="g in groups">
    <div class="dmg-trace-sec" :key="'s' + g.section + g.rows[0].idx">{{ sectionLabel(g.section) }}</div>
    <template v-for="s in g.rows">
      <div :key="'r' + s.idx" class="dmg-trace-row" :class="{ 'dmg-trace-noop': isNoop(s), 'dmg-trace-has-src': srcOf(s).length }"
          @click="srcOf(s).length && toggle(s)">
        <span class="dmg-trace-label">
          <i v-if="srcOf(s).length" :class="open[s.key] ? 'el-icon-caret-bottom' : 'el-icon-caret-right'" class="dmg-trace-caret"></i>{{ stepLabel(s) }}
        </span>
        <span class="dmg-trace-op">{{ opText(s) }}</span>
        <span class="dmg-trace-val">{{ range(s) }}</span>
      </div>
      <div v-for="(c, ci) in (s.children || [])" :key="'c' + s.idx + '-' + ci" class="dmg-trace-row dmg-trace-child">
        <span class="dmg-trace-label">↳ {{ stepLabel(c) }}</span>
        <span class="dmg-trace-op">{{ opText(c) }}</span>
        <span class="dmg-trace-val">{{ range(c) }}</span>
      </div>
      <div v-if="open[s.key] && srcOf(s).length" :key="'src' + s.idx" class="dmg-trace-src">
        <div v-for="r in srcOf(s)" :key="r.key" class="dmg-trace-src-group">
          <div class="dmg-trace-src-head"><span>{{ r.label }}</span><span>{{ r.value }}{{ r.unit }}</span></div>
          <div v-for="(it, ii) in r.items" :key="ii" class="dmg-trace-src-item"><span>{{ it.source }}</span><span>{{ it.value }}{{ r.unit }}</span></div>
        </div>
      </div>
    </template>
  </template>
  <div v-if="trace && trace.hits > 1" class="dmg-trace-row dmg-trace-total">
    <span class="dmg-trace-label">{{ t('ui.dmgstep.totalhits', '總傷害') }}</span>
    <span class="dmg-trace-op">×{{ trace.hits }} {{ t('ui.dmgtrace.hits', '次') }}</span>
    <span class="dmg-trace-val">{{ steps.length ? range({ after: steps[steps.length - 1].after.map(v => v * trace.hits) }) : '' }}</span>
  </div>
  <div v-if="noopCount" class="dmg-trace-toggle" @click="showNoop = !showNoop">
    <i :class="showNoop ? 'el-icon-arrow-up' : 'el-icon-arrow-down'"></i>
    {{ showNoop ? t('ui.dmgtrace.hidenoop', '隱藏沒有作用的乘區') : t('ui.dmgtrace.shownoop', '顯示沒有作用的乘區') + ' (' + noopCount + ')' }}
  </div>
</div>`,
    });
})();
