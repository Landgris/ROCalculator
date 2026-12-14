/*
 * 符文石碑選擇視窗：照遊戲的分頁列出石碑，點石碑看 6 格符文並勾選，加上強化值。
 *
 * 資料：data/rune_<版本>.json（worker/tools/build-rune-data.mjs 從客戶端 System/Rune/*.lub 產生）
 *   { date, tabs: [{ id, label, sets: [{ id, name, slots: [符文名稱 | null ×6], desc: [[需要符文數, [說明行]]], max, ok }] }] }
 * 寫回的 gameItem：id = 石碑 id、refine = 強化、runeMask = 勾了哪幾格（bit i = 第 i+1 格）、runeOpen = 勾選數。
 * 效果只看 runeOpen（腳本 get(263)）與 refine（get(264)），由 Worker 照 equipmentproperties 算。
 *
 *   <rune-tablet-dialog ref="runeTablet" :app="$root"></rune-tablet-dialog>
 *   this.$refs.runeTablet.open(pi)
 */
(function () {
    'use strict';

    const cache = new Map(); // 版本 → Promise<資料>

    function loadRuneData(app, version) {
        if (!cache.has(version)) {
            const p = fetch(app.dataPath('rune_' + version + '.json'))
                .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
                .then(d => Object.freeze(d));
            p.catch(() => cache.delete(version)); // 失敗了下次開視窗再試
            cache.set(version, p);
        }
        return cache.get(version);
    }

    // 只知道開了幾個（舊存檔、角色匯入）：當成前 N 個有符文的格子
    function maskFromCount(set, n) {
        let mask = 0;
        set.slots.forEach((s, i) => { if (s && n > 0) { mask |= 1 << i; n--; } });
        return mask;
    }
    const fullMask = (set) => set.slots.reduce((m, s, i) => (s ? m | (1 << i) : m), 0);

    // 角色匯入：ROHuginn 送的是「這個分頁擁有的符文 id」（0x0BCC），對照石碑的 6 格 → 勾選。
    // 勾選數跟遊戲給的件數（open）對不上就回傳 0（照件數顯示前 N 格，不猜）
    async function maskFromOwned(app, version, tabletId, ownedIds, open) {
        if (!Array.isArray(ownedIds) || !tabletId) return 0;
        const data = await loadRuneData(app, version);
        let set = null;
        for (const tb of data.tabs) { set = tb.sets.find(s => s.id === tabletId); if (set) break; }
        if (!set || !set.rids) return 0;
        const own = new Set(ownedIds.map(Number));
        const mask = set.rids.reduce((m, rid, i) => (rid && own.has(rid) ? m | (1 << i) : m), 0);
        return GameEquip.runeMaskCount(mask) === Number(open) ? mask : 0;
    }

    Vue.component('rune-tablet-dialog', {
        props: { app: { type: Object, required: true } },
        data() {
            return { visible: false, pi: -1, data: null, loading: false, error: '', tab: null, selId: 0, mask: 0, refine: 0, query: '' };
        },
        computed: {
            t() { return this.app.t; },
            current() { return (this.pi > -1 && this.app.equipspartlist[this.pi].gameItem) || GameEquip.emptyGameItem(); },
            tabs() { return (this.data && this.data.tabs) || []; },
            allSets() { return this.tabs.flatMap(tb => tb.sets.map(s => ({ ...s, tabLabel: tb.label }))); },
            // 有搜尋字時跨分頁找（石碑名稱或符文名稱），否則列目前分頁
            shownSets() {
                const q = this.query.trim().toLowerCase();
                if (q) return this.allSets.filter(s => s.name.toLowerCase().includes(q) || s.slots.some(r => r && r.toLowerCase().includes(q)));
                const tb = this.tabs.find(x => x.id === this.tab);
                return tb ? tb.sets : [];
            },
            sel() { return this.allSets.find(s => s.id === this.selId) || null; },
            count() { return GameEquip.runeMaskCount(this.mask); },
            total() { return this.sel ? this.sel.slots.filter(Boolean).length : 0; },
            changed() {
                const c = this.current;
                if (!this.sel) return false;
                const curMask = c.id === this.sel.id ? (c.runeMask || maskFromCount(this.sel, c.runeOpen)) : -1;
                return c.id !== this.sel.id || curMask !== this.mask || (c.refine || 0) !== this.refine;
            },
        },
        methods: {
            async open(pi) {
                this.pi = pi;
                this.query = '';
                this.error = '';
                this.visible = true;
                const version = this.app.gameEquipVersion;
                this.loading = true;
                try {
                    this.data = await loadRuneData(this.app, version);
                } catch (e) {
                    console.warn('[rune] 石碑資料載入失敗:', e);
                    this.data = null;
                    this.error = this.t('ui.rune.loadfail', '石碑資料載入失敗');
                } finally {
                    this.loading = false;
                }
                const c = this.current;
                const hit = c.id ? this.allSets.find(s => s.id === c.id) : null;
                if (hit) {
                    this.selId = hit.id;
                    this.mask = c.runeMask || maskFromCount(hit, c.runeOpen);
                    this.tab = this.tabs.find(tb => tb.sets.some(s => s.id === hit.id)).id;
                } else {
                    this.selId = 0;
                    this.mask = 0;
                    this.tab = this.tabs.length ? this.tabs[0].id : null;
                }
                this.refine = Number(c.refine) || 0;
            },
            pick(s) {
                if (s.id === this.selId) return;
                this.selId = s.id;
                const c = this.current;
                // 換到身上這個：還原它的勾選；換別的：預設全開（大多數人都是集滿）
                this.mask = c.id === s.id ? (c.runeMask || maskFromCount(s, c.runeOpen)) : fullMask(s);
                this.refine = Math.min(this.refine, s.max || 15);
            },
            toggle(i) {
                if (!this.sel || !this.sel.slots[i]) return;
                this.mask ^= 1 << i;
            },
            setAll(on) { if (this.sel) this.mask = on ? fullMask(this.sel) : 0; },
            tierOn(n) { return this.count >= n; },
            isWorn(s) { return this.current.id === s.id; },
            apply() {
                if (!this.sel || !this.sel.ok) return;
                const g = GameEquip.normalizeGameItem({ id: this.sel.id, refine: this.refine, grade: 0, slots: [0, 0, 0, 0], runeOpen: this.count, runeMask: this.mask });
                this.app.onGameItemInput(this.pi, g);
                this.visible = false;
            },
            remove() {
                this.app.onGameItemInput(this.pi, null);
                this.visible = false;
            },
        },
        template: `
<el-dialog :visible.sync="visible" custom-class="rune-dialog" width="880px" append-to-body :close-on-click-modal="true"
    :title="t('ui.rune.title', '符文石碑')">
  <div v-if="loading" class="rune-msg"><i class="el-icon-loading"></i></div>
  <div v-else-if="error" class="rune-msg">{{ error }}</div>
  <div v-else-if="!tabs.length" class="rune-msg">{{ t('ui.rune.nodata', '這個版本目前沒有符文石碑') }}</div>
  <template v-else>
    <div class="rune-top">
      <div class="rune-tabs">
        <span v-for="tb in tabs" :key="tb.id" class="rune-tab" :class="{ on: !query && tab === tb.id, worn: tb.sets.some(isWorn) }"
            @click="tab = tb.id; query = ''">{{ tb.label }}</span>
      </div>
      <el-input v-model="query" size="mini" clearable prefix-icon="el-icon-search" class="rune-search"
          :placeholder="t('ui.rune.search', '搜尋石碑或符文')"></el-input>
    </div>
    <div class="rune-body">
      <div class="rune-sets">
        <div v-for="s in shownSets" :key="s.id" class="rune-card" :class="{ sel: s.id === selId, worn: isWorn(s), off: !s.ok }" @click="pick(s)">
          <div class="rune-card-name">{{ s.name }}</div>
          <div class="rune-card-sub">
            <span v-if="query" class="rune-card-tab">{{ s.tabLabel }}</span>
            <span>{{ t('ui.rune.slotcount', '{n} 格').replace('{n}', s.slots.filter(Boolean).length) }}</span>
            <span v-if="isWorn(s)" class="rune-card-worn">{{ t('ui.rune.worn', '使用中') }}</span>
            <span v-if="!s.ok" class="rune-card-na">{{ t('ui.rune.unsupported', '計算機不支援') }}</span>
          </div>
        </div>
        <div v-if="!shownSets.length" class="rune-msg">{{ t('ui.rune.nomatch', '找不到符合的石碑') }}</div>
      </div>
      <div class="rune-detail">
        <template v-if="sel">
          <div class="rune-detail-title">{{ sel.name }} <span class="rune-detail-id">{{ sel.id }}</span></div>
          <div v-if="!sel.ok" class="rune-na-note">{{ t('ui.rune.unsupportednote', '這個石碑的效果計算機還沒支援，只能查看') }}</div>
          <div class="rune-slots">
            <div v-for="(r, i) in sel.slots" :key="i" class="rune-slot" :class="{ empty: !r, on: r && (mask & (1 << i)) }"
                :title="r || ''" @click="toggle(i)">
              <template v-if="r"><i :class="(mask & (1 << i)) ? 'el-icon-success' : 'el-icon-circle-plus-outline'"></i><span>{{ r }}</span></template>
            </div>
          </div>
          <div class="rune-ctrl">
            <span class="rune-count">{{ t('ui.rune.opened', '已開啟') }} {{ count }} / {{ total }}</span>
            <el-button size="mini" @click="setAll(true)">{{ t('ui.rune.all', '全開') }}</el-button>
            <el-button size="mini" @click="setAll(false)">{{ t('ui.rune.none', '全關') }}</el-button>
          </div>
          <div class="rune-ctrl">
            <span class="rune-refine-label">{{ t('ui.rune.refine', '強化') }}</span>
            <refine-input class="rune-refine" :class="{ 'game-has-value': refine > 0 }" :value="refine" :min="0" :max="sel.max || 15"
                :title="t('ui.gameitem.runerefine', '石碑精煉')" @change="refine = $event"></refine-input>
            <span class="rune-refine-max">/ +{{ sel.max || 15 }}</span>
          </div>
          <div class="rune-tiers">
            <div v-for="d in sel.desc" :key="d[0]" class="rune-tier" :class="{ on: tierOn(d[0]) }">
              <div class="rune-tier-head">{{ t('ui.rune.tier', '{n} 符文').replace('{n}', d[0]) }}</div>
              <div v-for="(l, j) in d[1]" :key="j" class="rune-tier-line">{{ l }}</div>
            </div>
            <div v-if="!sel.desc.length" class="rune-msg">{{ t('ui.rune.nodesc', '遊戲裡沒有這個石碑的說明') }}</div>
          </div>
        </template>
        <div v-else class="rune-msg">{{ t('ui.rune.pickhint', '點左邊的石碑查看符文') }}</div>
      </div>
    </div>
  </template>
  <span slot="footer" class="rune-footer">
    <el-button v-if="current.id" size="small" type="danger" plain icon="el-icon-delete" @click="remove">{{ t('ui.rune.remove', '卸下石碑') }}</el-button>
    <span class="rune-footer-space"></span>
    <el-button size="small" @click="visible = false">{{ t('ui.common.cancel', '取消') }}</el-button>
    <el-button size="small" type="primary" :disabled="!sel || !sel.ok || !changed" @click="apply">{{ t('ui.rune.apply', '套用') }}</el-button>
  </span>
</el-dialog>`,
    });

    window.RuneTablet = { loadRuneData, maskFromOwned };
})();
