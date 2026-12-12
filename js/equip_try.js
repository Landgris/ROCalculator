/*
 * 裝備試穿（裝備差異預覽）：在對話框裡選裝備 / 精煉 / 洞，先看換上後的傷害、DPS 差多少，按「穿上」才真的換。
 *
 * 試算用 js/equip_trial.js（EquipTrial.run），一次送「目前裝備」與「換上後」兩組，數字跟真的穿上後畫面上的一樣。
 * 主指標跟快速比較同一套（currentDamageMetrics：有 DPS 看 DPS，沒有看技能傷害）。
 * 目前只支援物理(0) / 魔法(1) 傷害類型（EquipTrial.SUPPORTED_DAMAGE_TYPES）。
 * 同一檔另有「裝備貢獻度」對話框（equip-contrib-dialog）。
 *
 *   <equip-try-dialog ref="equipTry" :app="$root"></equip-try-dialog>
 *   this.$refs.equipTry.open(pi)
 */
(function () {
    'use strict';

    const fmt = (v) => (v == null || !isFinite(v) ? '-' : Math.round(v).toLocaleString('en-US'));
    const f2 = (v) => (v == null || !isFinite(v) ? '-' : (Math.round(v * 100) / 100).toString());
    const pct = (a, b) => (a && isFinite(a) && isFinite(b) ? (b - a) / a * 100 : null);

    Vue.component('equip-try-dialog', {
        props: { app: { type: Object, required: true } },
        data() {
            return { visible: false, pi: -1, cand: null, loading: false, error: '', base: null, after: null, seq: 0 };
        },
        computed: {
            t() { return this.app.t; },
            part() { return this.pi > -1 ? this.app.equipspartlist[this.pi] : null; },
            partLabel() { return this.part ? this.t(this.part.id, this.part.label) : ''; },
            gameSlot() { return this.pi > -1 ? this.app.partGameSlot(this.pi) : 0; },
            current() { return (this.part && this.part.gameItem) || GameEquip.emptyGameItem(); },
            supported() { return EquipTrial.SUPPORTED_DAMAGE_TYPES.includes(Number(this.app.skill.DamageTypeIdx)); },
            same() { return JSON.stringify(GameEquip.normalizeGameItem(this.cand || {})) === JSON.stringify(GameEquip.normalizeGameItem(this.current)); },
            // 比較列：技能傷害 / DPS / ASPD / 詠唱 + 延遲
            rows() {
                const a = this.base && this.base.metrics, b = this.after && this.after.metrics;
                if (!a || !b) return [];
                const out = [];
                const dmgLabel = a.primary && a.primary.kind === 'critexp' ? this.t('ui.equiptry.dmgcrit', '技能傷害（含暴擊期望）')
                    : a.primary && a.primary.kind === 'total' ? this.t('ui.equiptry.dmgtotal', '技能總傷害') : this.t('ui.equiptry.dmg', '技能傷害');
                out.push({ key: 'dmg', label: dmgLabel, a: fmt(a.primary.avg), b: fmt(b.primary.avg), d: pct(a.primary.avg, b.primary.avg), main: a.dps == null });
                if (a.dps != null) out.push({ key: 'dps', label: 'DPS', a: fmt(a.dps), b: fmt(b.dps), d: pct(a.dps, b.dps), main: true });
                if (a.aspd || b.aspd) out.push({ key: 'aspd', label: 'ASPD', a: f2(a.aspd), b: f2(b.aspd), d: null, diff: f2(b.aspd - a.aspd) });
                const cd = (m) => (Number(m.castTime) || 0) + (Number(m.delayTime) || 0);
                if (cd(a) || cd(b)) out.push({ key: 'cast', label: this.t('ui.equiptry.castdelay', '詠唱 + 延遲'), a: f2(cd(a)) + 's', b: f2(cd(b)) + 's', d: null, diff: f2(cd(b) - cd(a)) + 's', lowerBetter: true });
                return out;
            },
            // 裝備效果的變化（Worker 算出的全身裝備合計，換上後 − 目前）
            fxRows() {
                const a = this.base && this.base.fx, b = this.after && this.after.fx;
                if (!a || !b) return [];
                const flat = (fx) => {
                    const m = new Map();
                    Object.keys(fx.totals || {}).forEach(id => m.set(id + '|', { id, targetId: null, value: Number(fx.totals[id]) || 0 }));
                    (fx.targeted || []).forEach(x => {
                        const k = x.id + '|' + x.targetId;
                        const prev = m.get(k);
                        m.set(k, { id: x.id, targetId: x.targetId, value: (prev ? prev.value : 0) + (Number(x.value) || 0) });
                    });
                    return m;
                };
                const ma = flat(a), mb = flat(b);
                const rows = [];
                new Set([...ma.keys(), ...mb.keys()]).forEach(k => {
                    const x = mb.get(k) || ma.get(k);
                    const d = Math.round(((mb.get(k) ? mb.get(k).value : 0) - (ma.get(k) ? ma.get(k).value : 0)) * 100) / 100;
                    if (!d) return;
                    const et = this.app.effecttypelist.find(e => e.id === x.id) || { id: x.id, label: x.id, opersymbol: '+', suffixsymbol: '' };
                    const eff = { EffectType: et, EffectNumber: d, targetId: x.targetId, Enable: true };
                    rows.push({ key: k, label: this.app.formatEffectLabelForEffect(eff), value: (d > 0 ? '+' : '') + d + (et.suffixsymbol || ''), up: d > 0 });
                });
                return rows;
            },
        },
        watch: {
            cand: { deep: true, handler() { this.schedule(); } },
        },
        methods: {
            open(pi) {
                this.pi = pi;
                this.cand = GameEquip.normalizeGameItem(Object.assign({}, this.current));
                this.base = this.after = null;
                this.error = '';
                this.visible = true;
            },
            onPick(v) { this.cand = v; },
            schedule() {
                clearTimeout(this._timer);
                if (!this.visible || !this.supported) return;
                if (this.same) { this.after = null; return; }
                this._timer = setTimeout(() => this.preview(), 500);
            },
            async preview() {
                const app = this.app;
                if (Object.values(app.apiLoading).some(Boolean) || app.gameEquipLoading) {
                    this._timer = setTimeout(() => this.preview(), 400);
                    return;
                }
                const seq = ++this.seq;
                const combo = { [this.pi]: GameEquip.normalizeGameItem(this.cand) };
                this.loading = true;
                this.error = '';
                try {
                    const out = await EquipTrial.run(app, [{}, combo]);
                    if (seq !== this.seq) return;
                    const bad = out.find(x => x.error);
                    if (bad) throw new Error(bad.error);
                    this.base = out[0];
                    this.after = out[1];
                } catch (e) {
                    if (seq !== this.seq) return;
                    console.warn('[equip-try]', e);
                    this.error = this.t('ui.panel.apierror', '連線失敗，請稍後再試');
                    this.after = null;
                } finally {
                    if (seq === this.seq) this.loading = false;
                }
            },
            async wear() {
                if (EquipTrial.busy) await new Promise(r => { const w = () => (EquipTrial.busy ? setTimeout(w, 100) : r()); w(); });
                this.app.onGameItemInput(this.pi, GameEquip.normalizeGameItem(this.cand));
                this.close();
            },
            close() { this.seq++; clearTimeout(this._timer); this.visible = false; this.loading = false; },
            itemText(g) {
                if (!g || !g.id) return this.t('ui.equiptry.none', '（沒有裝備）');
                return (g.refine ? '+' + g.refine + ' ' : '') + this.app.gameItemName(g.id);
            },
            pctText(d) { return d == null ? '' : (d >= 0 ? '+' : '') + d.toFixed(1) + '%'; },
        },
        template: `
<el-dialog :visible="visible" v-on:close="close" custom-class="Dialogue-container dmg-trace-dialog equip-try-dialog" width="560px" top="60px" :append-to-body="true">
  <span slot="title">{{ t('ui.equiptry.title', '試穿') }} · {{ partLabel }}</span>
  <div v-if="pi > -1" class="equip-try-body">
    <div class="equip-try-cur">{{ t('ui.equiptry.current', '目前') }}：{{ itemText(current) }}</div>
    <game-item-picker :show-grade="app.gameShowGrade" :value="cand" :game-slot="gameSlot" :items="app.gameItemNames" :t="t"
        desc-key="try" v-on:desc="app.toggleGameDesc" v-on:input="onPick"></game-item-picker>
    <div v-if="!supported" class="equip-try-note">{{ t('ui.equiptry.unsupported', '目前只支援物理 / 魔法技能的試穿預覽，仍可直接穿上') }}</div>
    <div v-else class="dmg-trace equip-try-result" v-loading="loading">
      <div class="dmg-trace-sec">{{ t('ui.equiptry.diff', '換上後') }}</div>
      <div v-if="same" class="equip-try-note">{{ t('ui.equiptry.pick', '選一件不同的裝備、精煉或洞，就會算出差異') }}</div>
      <template v-else-if="rows.length">
        <div v-for="r in rows" :key="r.key" class="dmg-trace-row equip-try-row" :class="{ 'equip-try-main': r.main }">
          <span class="dmg-trace-label">{{ r.label }}</span>
          <span class="equip-try-val">{{ r.a }} → {{ r.b }}</span>
          <span class="equip-try-pct" :class="r.d != null ? (r.d > 0 ? 'up' : r.d < 0 ? 'down' : '') : ''">{{ r.d != null ? pctText(r.d) : (r.diff && !/^-?0(s)?$/.test(r.diff) ? ((r.diff[0] === '-' ? '' : '+') + r.diff) : '') }}</span>
        </div>
        <div v-if="fxRows.length" class="dmg-trace-sec">{{ t('ui.equiptry.fx', '裝備效果變化') }}</div>
        <div v-for="r in fxRows" :key="r.key" class="dmg-trace-row equip-try-row">
          <span class="dmg-trace-label">{{ r.label }}</span>
          <span class="equip-try-pct" :class="r.up ? 'up' : 'down'">{{ r.value }}</span>
        </div>
      </template>
      <div v-else-if="error" class="equip-try-note err">{{ error }}</div>
    </div>
  </div>
  <span slot="footer">
    <el-button size="small" v-on:click="close">{{ t('ui.common.cancel', '取消') }}</el-button>
    <el-button size="small" type="primary" :disabled="same" v-on:click="wear">{{ t('ui.equiptry.wear', '穿上') }}</el-button>
  </span>
</el-dialog>`,
    });

    /*
     * 裝備貢獻度：每個有裝備的部位「拿掉後」傷害 / DPS 掉多少，依掉最多的排序。一批送出（每個部位一組）。
     *   <equip-contrib-dialog ref="equipContrib" :app="$root"></equip-contrib-dialog>
     *   this.$refs.equipContrib.open()
     */
    Vue.component('equip-contrib-dialog', {
        props: { app: { type: Object, required: true } },
        data() { return { visible: false, loading: false, error: '', rows: [], base: null, useDps: false, done: 0, total: 0 }; },
        computed: {
            t() { return this.app.t; },
            supported() { return EquipTrial.SUPPORTED_DAMAGE_TYPES.includes(Number(this.app.skill.DamageTypeIdx)); },
        },
        methods: {
            async open() {
                this.visible = true;
                this.rows = [];
                this.error = '';
                if (this.supported) await this.compute();
            },
            // 有裝道具、沒被佔用的部位
            parts() {
                const app = this.app;
                return app.equipspartlist.map((p, pi) => pi).filter(pi => {
                    const g = app.equipspartlist[pi].gameItem;
                    return g && g.id && app.partGameSlot(pi) && app.occupiedParts[pi] === undefined;
                });
            },
            async compute() {
                const app = this.app;
                for (let i = 0; i < 100 && (Object.values(app.apiLoading).some(Boolean) || app.gameEquipLoading); i++) await new Promise(r => setTimeout(r, 100));
                const pis = this.parts();
                if (!pis.length) return;
                this.loading = true;
                this.done = 0;
                this.total = pis.length + 1;
                try {
                    const out = await EquipTrial.run(app, [{}].concat(pis.map(pi => ({ [pi]: null }))), (d, n) => { this.done = d; this.total = n; });
                    if (out[0].error) throw new Error(out[0].error);
                    const base = out[0].metrics;
                    this.base = base;
                    this.useDps = base.dps != null;
                    const val = m => (this.useDps ? m.dps : m.primary.avg);
                    this.rows = pis.map((pi, i) => {
                        const r = out[i + 1], part = app.equipspartlist[pi], g = part.gameItem;
                        const row = { pi, part: this.t(part.id, part.label), item: (g.refine ? '+' + g.refine + ' ' : '') + app.gameItemName(g.id) };
                        if (r.error) return Object.assign(row, { error: true, d: null });
                        const a = val(base), b = val(r.metrics);
                        return Object.assign(row, { after: b, d: pct(a, b) });
                    }).sort((x, y) => (x.d == null) - (y.d == null) || (x.d || 0) - (y.d || 0));
                } catch (e) {
                    console.warn('[equip-contrib]', e);
                    this.error = this.t('ui.panel.apierror', '連線失敗，請稍後再試');
                } finally {
                    this.loading = false;
                }
            },
            pctText(d) { return d == null ? '-' : (d > 0 ? '+' : '') + d.toFixed(1) + '%'; },
            fmt,
            jump(pi) {
                const el = document.getElementById('equip-anchor-' + this.app.equipspartlist[pi].id);
                this.visible = false;
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            },
        },
        template: `
<el-dialog :visible.sync="visible" custom-class="Dialogue-container dmg-trace-dialog equip-try-dialog" width="560px" top="60px" :append-to-body="true">
  <span slot="title">{{ t('ui.equipcontrib.title', '裝備貢獻度') }}</span>
  <div v-if="!supported" class="equip-try-note">{{ t('ui.equipcontrib.unsupported', '目前只支援物理 / 魔法技能') }}</div>
  <div v-else class="dmg-trace equip-try-result" v-loading="loading" :element-loading-text="loading ? done + ' / ' + total : ''">
    <div class="equip-try-note">{{ t('ui.equipcontrib.note', '各部位拿掉後的變化（{0}），掉越多代表這件越重要').replace('{0}', useDps ? 'DPS' : t('ui.equiptry.dmg', '技能傷害')) }}</div>
    <div v-if="base" class="dmg-trace-row equip-try-row equip-try-main">
      <span class="dmg-trace-label">{{ t('ui.equiptry.current', '目前') }}</span>
      <span class="equip-try-val">{{ fmt(useDps ? base.dps : base.primary.avg) }}</span>
      <span class="equip-try-pct"></span>
    </div>
    <div v-for="r in rows" :key="r.pi" class="dmg-trace-row equip-try-row equip-contrib-row" v-on:click="jump(r.pi)">
      <span class="dmg-trace-label"><b>{{ r.part }}</b> <span class="equip-contrib-item">{{ r.item }}</span></span>
      <span class="equip-try-val">{{ r.error ? '-' : fmt(r.after) }}</span>
      <span class="equip-try-pct" :class="r.d == null ? '' : r.d < 0 ? 'down' : r.d > 0 ? 'up' : ''">{{ pctText(r.d) }}</span>
    </div>
    <div v-if="!loading && !rows.length && !error" class="equip-try-note">{{ t('ui.equipcontrib.empty', '沒有穿任何遊戲道具') }}</div>
    <div v-if="error" class="equip-try-note err">{{ error }}</div>
  </div>
  <span slot="footer">
    <el-button size="small" icon="el-icon-refresh" :disabled="loading || !supported" v-on:click="compute">{{ t('ui.equipcontrib.refresh', '重新計算') }}</el-button>
  </span>
</el-dialog>`,
    });
})();
