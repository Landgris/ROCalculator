/*
 * 遊戲道具選裝（依 item_id 選裝備/卡片/附魔，效果由 Worker /compute-equip 依 equipmentproperties 算）。
 *
 * 這個檔案只有「選道具」的 UI 與一些對照常數，不含任何裝備效果資料或解析邏輯——
 * 那些都在 Worker（不公開）。前端只知道道具 id、名稱、可裝部位（data/item_names_<version>.json）。
 *
 * 部位編號：前端 equipspartlist 的 index 保持不變（舊存檔依 index 讀取），另用 PART_GAME_SLOT
 * 對照成遊戲部位編號送給 Worker。
 */
(function () {
    // 有預轉資料的版本（Worker 的 versions.mjs 有登記的才放進來）
    const GAME_ITEM_VERSIONS = ['twro', 'twroz', 'roz-global'];
    // 可以上傳自己語言 iteminfo 的版本（Global 官方 iteminfo 分很多語言檔，網站只放英文）
    const USER_ITEMINFO_VERSIONS = ['roz-global'];
    // 所有資料版本（設定頁列日期用；沒有預轉資料的版本顯示「尚無資料」）
    const ALL_VERSIONS = [
        { key: 'twro', label: 'TwRO' },
        { key: 'twroz', label: 'TwROZero' },
        { key: 'roz-global', label: 'GlobalROZero' },
    ];

    // equipspartlist index → 遊戲部位 slot（GetRefineLevel 等函式的參數）
    const PART_GAME_SLOT = {
        0: 4,    // 主手
        1: 3,    // 副手
        2: 10,   // 頭上
        3: 11,   // 頭中
        4: 12,   // 頭下
        5: 2,    // 鎧甲
        6: 5,    // 披肩
        7: 6,    // 鞋子
        8: 7,    // 飾品（右）
        9: 8,    // 飾品（左）
        11: 41,  // 服飾頭上
        33: 42,  // 服飾頭中
        34: 43,  // 服飾頭下
        35: 44,  // 服飾斗篷
        10: 30,  // 影子衣服
        36: 31,  // 影子手套
        37: 33,  // 影子戰靴
        38: 32,  // 影子盾牌
        39: 34,  // 影子耳環（右）
        40: 35,  // 影子墜子（左）
        29: 100, // 符文石碑
        28: 101, // 寵物（寵物蛋）
    };

    // 寵物親密度 → 親密階段（腳本的 GetPetRelationship()）。[最低親密度, 階段]，由高到低。
    // 只有「1000 = 4（非常親密）」是使用者確認的，其他界線都未驗證，要改只改這張表
    const PET_RELATION_TABLE = [[910, 4], [750, 3], [250, 2], [100, 1], [0, 0]];
    const PET_RELATION_LABEL = ['非常陌生', '稍微陌生', '普通', '有點親密', '非常親密'];
    const PET_SLOT = 101, PET_INTIMACY_MAX = 1000;
    function petRelation(intimacy) {
        const n = Number(intimacy) || 0;
        const row = PET_RELATION_TABLE.find(r => n >= r[0]);
        return row ? row[1] : 0;
    }
    function petRelationText(t, intimacy) {
        const r = petRelation(intimacy);
        return t('ui.pet.relation' + r, PET_RELATION_LABEL[r]);
    }

    // 遊戲武器類型編號 → 前端 weapontypelist id
    const WEAPON_TYPE_BY_NUM = {
        0: 'Empty', 1: 'Daggers', 2: 'OneHandedSwords', 3: 'TwoHandedSword', 4: 'Spears', 5: 'SpearsTwoHand',
        6: 'Axes', 7: 'AxesTwoHand', 8: 'Maces', 10: 'Rods', 11: 'Bows', 12: 'Knuckles', 13: 'Instruments',
        14: 'Whips', 15: 'Books', 16: 'Katars', 17: 'Pistol', 18: 'Rifle', 19: 'Gatling', 20: 'Shotgun',
        21: 'Grenade', 22: 'Shuriken', 23: 'RodsTwoHand',
    };

    // 前端職業（classid）+ 階段 → RO 職業數字 ID（get(19) / GetPureJob 用）
    // 每列：[二轉, 二轉轉生, 三轉, 三轉轉生, 四轉]；沒有的階段沿用最接近的值
    const JOB_IDS = {
        RK: [7, 4008, 4054, 4060, 4252], GX: [12, 4013, 4059, 4065, 4254], AB: [8, 4009, 4057, 4063, 4256],
        RA: [11, 4012, 4056, 4062, 4257], WL: [9, 4010, 4055, 4061, 4255], ME: [10, 4011, 4058, 4064, 4253],
        RG: [14, 4015, 4066, 4073, 4258], SC: [17, 4018, 4072, 4079, 4260], SU: [15, 4016, 4070, 4077, 4262],
        MI: [19, 4020, 4068, 4075, 4263], WA: [20, 4021, 4069, 4076, 4264], SO: [16, 4017, 4067, 4074, 4261],
        GE: [18, 4019, 4071, 4078, 4259],
        KO: [4211, 4211, 4211, 4211, 4304], OB: [4212, 4212, 4212, 4212, 4305], RE: [4215, 4215, 4215, 4215, 4306],
        SE: [4239, 4239, 4239, 4239, 4302], SL: [4240, 4240, 4240, 4240, 4303], SUM: [4218, 4218, 4218, 4218, 4308],
        SN: [23, 23, 4190, 4190, 4307],
    };

    function jobIdOf(status) {
        const row = JOB_IDS[status && status.classid];
        if (!row) return 0;
        const tier = status.JobMaxPointType || '';
        const trans = !!status.Transcendent;
        if (tier === '4th') return row[4];
        if (tier === '3rd') return trans ? row[3] : row[2];
        return trans ? row[1] : row[0]; // 2nd / 2nd_extend / 未設定
    }

    function runeMaskCount(mask) {
        let n = 0;
        for (let m = Number(mask) || 0; m; m >>= 1) n += m & 1;
        return n;
    }

    function emptyGameItem() {
        return { id: 0, refine: 0, grade: 0, slots: [0, 0, 0, 0], runeOpen: 0 };
    }

    // 舊存檔/不完整物件 → 完整格式；沒有道具、沒有洞、也沒調精煉 / 階級時回傳 null
    // （沒選道具但調了精煉要留著：其他部位的卡片 / 裝備腳本會查這格的精煉，例如卡片看披肩精煉）
    function normalizeGameItem(g) {
        if (!g || typeof g !== 'object') return null;
        const slots = Array.isArray(g.slots) ? g.slots.slice(0, 4).map(x => Number(x) || 0) : [];
        while (slots.length < 4) slots.push(0);
        const out = {
            id: Number(g.id) || 0, refine: Number(g.refine) || 0, grade: Number(g.grade) || 0,
            slots, runeOpen: Number(g.runeOpen) || 0,
        };
        // 寵物親密度 0~1000：0 就不放這個欄位，其他部位與舊存檔的內容不變
        const intimacy = Math.max(0, Math.min(PET_INTIMACY_MAX, Math.round(Number(g.intimacy) || 0)));
        if (intimacy) out.intimacy = intimacy;
        // 石碑勾了哪幾格符文（bit i = 第 i+1 格，選擇視窗用）：有勾選時開啟數一律 = 勾選數；
        // 沒有這個欄位（舊存檔、角色匯入只知道數量）就照 runeOpen，視窗顯示成前 N 格
        const runeMask = (Number(g.runeMask) || 0) & 63;
        if (runeMask) { out.runeMask = runeMask; out.runeOpen = runeMaskCount(runeMask); }
        if (!out.id && slots.every(x => !x) && !out.refine && !out.grade) return null;
        return out;
    }

    const MAX_OPTIONS = 60;

    // 服飾道具（部位 41~44 或名稱以「(服飾)」開頭）：搜尋時一律忽略，只有服飾部位自己的選擇會列出
    function isCostumeItem(it) {
        return it[2].some(s => s >= 41 && s <= 44) || /^\(服飾\)/.test(it[1]);
    }

    // 同名但效果不同的道具，選好之後分不出來：名稱後面補上效果（只改使用者指定的這幾個）
    // '*' = 所有版本；其他 key = 只有該版本（同一個 id 在別的版本可能沒有同名問題）
    const NAME_SUFFIX = {
        // RO 版「技能後延遲Lv.1~3」各有兩個同名附魔（2026-12-01）
        '*': {
            4948: '(-2%)', 4949: '(-4%)', 4950: '(-6%)',
            310851: '(-1%)', 310852: '(-3%)', 310853: '(-5%)',
        },
        // 服飾頭中的暴擊附魔，官方名稱只有「致命」，跟頭上/頭下/披肩（29359~29361）同一組套裝（2026-12-02）
        twro: { 29047: '(頭中)' },
        twroz: { 29047: '(頭中)' },
        'roz-global': { 29047: '(Middle)' },
    };
    // 只用來搜尋、不顯示的別名：官方名稱跟玩家習慣叫法不同的道具
    const SEARCH_ALIAS = {
        29047: ['暴擊石(頭中)', '暴擊(頭中)', 'Critical Stone (Middle)'],
    };
    // 一件裝備同時佔多個部位：頭飾（10/11/12）、服飾頭飾（41/42/43）的組合。
    // 武器 4,3、飾品 7,8 是「左右擇一」不是同時佔用，不算
    const OCCUPY_GROUPS = [[10, 11, 12], [41, 42, 43]];
    function occupySlots(slots) {
        if (!slots || slots.length < 2) return null;
        const g = OCCUPY_GROUPS.find(grp => slots.every(x => grp.includes(x)));
        return g ? slots.slice().sort((a, b) => a - b) : null;
    }
    // 卡片/附魔可以插的部位（equipspartlist index，依優先順序）；看不出來 = []
    const CARD_PARTS = [
        [/^(武器|Weapon)$/i, [0, 1]], [/^(盾牌|Shield)$/i, [1]], [/^(頭具|頭盔|Headgear|Helmet)$/i, [2, 3, 4]],
        [/^(鎧甲|盔甲|Armor)$/i, [5]], [/^(披肩|Garment)$/i, [6]], [/^(靴子|鞋子|Shoes)$/i, [7]],
        [/^(飾品|Accessory)$/i, [8, 9]], [/^(飾品\(右\)|Accessory \(Right\))$/i, [8]], [/^(飾品\(左\)|Accessory \(Left\))$/i, [9]],
    ];
    const COSTUME_SUFFIX = { '頭上': 11, '頭中': 33, '頭下': 34, '披肩': 35, '雙重': 35, upper: 11, middle: 33, lower: 34, garment: 35 };
    function cardParts(name, lines) {
        for (const raw of lines || []) {
            const l = raw.replace(/\^[0-9a-fA-F]{6}/g, '').trim();
            const m = /^(?:裝備|裝置|Equipped on|Equippable by)\s*[:：]\s*(.+)$/i.exec(l);
            const hit = m && CARD_PARTS.find(c => c[0].test(m[1].trim()));
            if (hit) return hit[1].slice();
        }
        const s = /[(（]\s*([^()（）]+?)\s*[)）]\s*$/.exec(name || '');
        const pi = s && COSTUME_SUFFIX[s[1].toLowerCase()];
        return pi !== undefined && pi !== null ? [pi] : [];
    }
    function applyNameSuffix(list, version) {
        const map = Object.assign({}, NAME_SUFFIX['*'], NAME_SUFFIX[version] || {});
        return list.map(x => {
            let name = x[1];
            if (map[x[0]]) name += ' ' + map[x[0]];
            // 第 5 欄 = 官方洞數，顯示成「名稱[1]」；只是顯示，插洞不受限制。名稱本來就有 [1] 的不重複加
            if (x[4] > 0 && !/\[\d\]$/.test(name)) name += '[' + x[4] + ']';
            return name === x[1] ? x : [x[0], name, ...x.slice(2)];
        });
    }

    // 道具清單第 4 欄 = 1 表示有階級（五級武器、二級防具）
    const gradeSetCache = new WeakMap();
    function itemHasGrade(items, id) {
        if (!id || !items || !items.length) return false;
        let set = gradeSetCache.get(items);
        if (!set) { set = new Set(items.filter(x => x[3] === 1).map(x => x[0])); gradeSetCache.set(items, set); }
        return set.has(Number(id));
    }

    // 遊戲部位 → 顯示名稱（搜尋結果標示可裝部位用）
    const SLOT_LABEL = { 4: '主手', 3: '副手', 10: '頭上', 11: '頭中', 12: '頭下', 2: '鎧甲', 5: '披肩', 6: '鞋子', 7: '飾品', 8: '飾品',
        30: '影子衣服', 31: '影子手套', 32: '影子盾牌', 33: '影子戰靴', 34: '影子耳環', 35: '影子墜子', 100: '石碑', 101: '寵物',
        41: '服飾頭上', 42: '服飾頭中', 43: '服飾頭下', 44: '服飾斗篷', [-1]: '卡片/附魔', [-2]: '彈藥' };
    function slotText(it) {
        return [...new Set(it[2].map(s => SLOT_LABEL[s] || s))].join('/');
    }

    // 名稱比對不分大小寫（Global 版是英文名稱，Sword / sword 都要找得到）；
    // 常打錯的同音字/異體字兩邊都換成同一個字再比（玩家常把「邪骸弓箭手卡片」打成「邪駭」）
    const NAME_ALIAS = { '駭': '骸', '臺': '台', '鍊': '煉' };
    const ALIAS_RE = new RegExp('[' + Object.keys(NAME_ALIAS).join('') + ']', 'g');
    // 比對時忽略大小寫、空白，全形括號當半形
    const normName = (s) => s.toLowerCase().replace(ALIAS_RE, c => NAME_ALIAS[c]).replace(/（/g, '(').replace(/）/g, ')').replace(/\s+/g, '');
    function nameMatch(name, q) {
        return normName(name).includes(normName(q));
    }
    // 第 6 欄 = 1：同名同能力的武器／防具中洞數較低的，名稱搜尋不列（用 ID 仍找得到；已選的照常顯示）
    // 部位是空的 = 沒有能力效果的附魔（特效石等）：搜尋不列，已插著的（角色匯入）才顯示名稱
    const isNameOnly = (x) => !x[2].length;
    const isLowerDup = (x) => x[5] === 1;
    // 道具名稱或搜尋別名符合
    function itemMatch(x, q) {
        return nameMatch(x[1], q) || (SEARCH_ALIAS[x[0]] || []).some(a => nameMatch(a, q));
    }

    // 依關鍵字篩選：數字 = 依 id 找（不受部位限制），再接名稱含這串數字的（「貝思波核心01」）；文字 = 名稱包含
    function filterItems(all, allowed, query, currentId, allowCostume) {
        const q = (query || '').trim();
        let list;
        if (/^\d+$/.test(q)) {
            list = all.filter(x => !isNameOnly(x) && String(x[0]).startsWith(q) && (allowCostume || !isCostumeItem(x)));
            const byId = new Set(list.map(x => x[0]));
            list = list.concat(allowed.filter(x => !isNameOnly(x) && !byId.has(x[0]) && itemMatch(x, q)));
        } else {
            const pool = allowed.filter(x => !isNameOnly(x));
            list = q ? pool.filter(x => itemMatch(x, q)) : pool;
        }
        list = list.slice(0, MAX_OPTIONS);
        if (currentId && !list.some(x => x[0] === currentId)) {
            const cur = all.find(x => x[0] === currentId);
            if (cur) list = [cur, ...list];
        }
        return list;
    }

    // 精煉輸入：編輯時是純數字，離開欄位後顯示「+10」；上下鍵/右側箭頭加減，限制在 min~max
    Vue.component('refine-input', {
        props: {
            value: { type: Number, default: 0 },
            min: { type: Number, default: 0 },
            max: { type: Number, default: 20 },
            stepBy: { type: Number, default: 1 },   // 上下鍵/箭頭一次加減多少
            disabled: { type: Boolean, default: false },
            prefix: { type: String, default: '+' },
            title: { type: String, default: '' },
        },
        data() { return { editing: false, text: '' }; },
        computed: {
            display() { return this.editing ? this.text : (this.prefix + (this.value || 0)); },
        },
        methods: {
            clamp(n) { n = Math.round(Number(n) || 0); return Math.min(this.max, Math.max(this.min, n)); },
            onFocus() { this.editing = true; this.text = String(this.value || 0); this.$nextTick(() => { const el = this.$el.querySelector('input'); if (el) el.select(); }); },
            onInput(v) { this.text = String(v).replace(/[^0-9]/g, ''); },
            commit() {
                const n = this.clamp(this.text === '' ? 0 : this.text);
                this.editing = false;
                if (n !== this.value) this.$emit('change', n);
            },
            step(d) {
                if (this.disabled) return;
                d *= this.stepBy;
                const n = this.clamp((this.editing ? Number(this.text) || 0 : this.value) + d);
                if (this.editing) this.text = String(n);
                if (n !== this.value) this.$emit('change', n);
            },
        },
        template: `
<div class="refine-input" :title="title">
  <el-input :value="display" size="small" :disabled="disabled" @focus="onFocus" @input="onInput" @blur="commit"
      @keyup.enter.native="$event.target.blur()" @keydown.up.native.prevent="step(1)" @keydown.down.native.prevent="step(-1)"></el-input>
  <div class="refine-input-arrows">
    <i class="el-icon-arrow-up" @mousedown.prevent="step(1)"></i>
    <i class="el-icon-arrow-down" @mousedown.prevent="step(-1)"></i>
  </div>
</div>`,
    });

    Vue.component('game-item-picker', {
        props: {
            value: { type: Object, default: null },
            gameSlot: { type: Number, required: true },
            items: { type: Array, default: () => [] },   // [[id, name, slots[]], ...]
            t: { type: Function, required: true },
            showGrade: { type: Boolean, default: false },
            descKey: { type: String, default: '' },   // 「裝備說明」視窗的 key 前綴（同一顆按鈕再按一次會關掉自己的視窗）
        },
        data() {
            return { mainQuery: '', slotQuery: ['', '', '', ''] };
        },
        computed: {
            g() { return this.value || emptyGameItem(); },
            isRune() { return this.gameSlot === 100; },
            isPet() { return this.gameSlot === PET_SLOT; },
            petStage() { return petRelationText(this.t, this.g.intimacy); },
            isCostumeSlot() { return this.gameSlot >= 41 && this.gameSlot <= 44; },
            // 階級下拉只在「這個版本有階級」且「選到的裝備有階級（五級武器/二級防具）」時出現
            gradeVisible() { return this.showGrade && !this.isRune && itemHasGrade(this.items, this.g.id); },
            allowedMain() { return this.items.filter(x => !isLowerDup(x) && x[2].includes(this.gameSlot) && (this.isCostumeSlot || !isCostumeItem(x))); },
            mainOptions() { return filterItems(this.items, this.allowedMain, this.mainQuery, this.g.id, this.isCostumeSlot); },
            nonCostume() { return this.items.filter(x => !isCostumeItem(x)); },
            itemName() { const it = this.g.id && this.items.find(x => x[0] === this.g.id); return it ? it[1] : (this.g.id ? String(this.g.id) : ''); },
        },
        methods: {
            // 洞：卡片與附魔在資料中沒有區分，所以不預設清單、不限分類，輸入名稱或 ID 才搜尋全部道具
            slotOptions(i) { return filterItems(this.items, this.slotQuery[i] ? this.nonCostume : [], this.slotQuery[i], this.g.slots[i]); },
            setSlotQuery(i, q) { this.$set(this.slotQuery, i, q); },
            slotFilter(i) { return (q) => this.setSlotQuery(i, q); },
            slotVisible(i, open) { if (!open) this.setSlotQuery(i, ''); },
            setMainQuery(q) { this.mainQuery = q; },
            onMainVisible(open) { if (!open) this.mainQuery = ''; },
            onMainChange(v) { this.emit({ id: Number(v) || 0 }); },
            onIntimacy(v) { this.emit({ intimacy: v || 0 }); },
            onRefine(v) { this.emit({ refine: v || 0 }); },
            onGrade(v) { this.emit({ grade: v }); },
            emit(patch) {
                const next = normalizeGameItem(Object.assign({}, this.g, patch));
                this.$emit('input', next);
                this.$emit('change', next);
            },
            setSlot(i, v) {
                const slots = this.g.slots.slice();
                slots[i] = Number(v) || 0;
                this.emit({ slots });
            },
        },
        template: `
<div class="game-item-picker">
  <el-row :gutter="4" type="flex" align="middle" class="effectline game-item-main">
    <el-col :span="isPet ? 12 : 17" class="game-item-with-btn">
      <el-button class="game-item-desc-btn" size="mini" icon="el-icon-document" :disabled="!g.id"
          :title="t('ui.gameitem.desc', '裝備說明')" @click="$emit('desc', { key: descKey + ':main', id: g.id, x: $event.clientX, y: $event.clientY })"></el-button>
      <div v-if="isRune" class="rune-pick-btn" :class="{ 'game-has-value': g.id }" role="button" tabindex="0"
          :title="t('ui.rune.picktip', '依遊戲分頁選擇符文石碑與符文')" @click="$emit('rune')" @keydown.enter="$emit('rune')">
        <span class="rune-pick-name">{{ g.id ? itemName : t('ui.rune.pick', '選擇符文石碑') }}</span>
        <span v-if="g.id" class="rune-pick-open">{{ t('ui.rune.opencount', '{n} 符文').replace('{n}', g.runeOpen || 0) }}</span>
        <i class="el-icon-arrow-right"></i>
      </div>
      <el-select v-else :class="{ 'game-has-value': g.id }" :value="g.id || null" filterable clearable size="small" style="width:100%"
          :filter-method="setMainQuery" @visible-change="onMainVisible"
          :placeholder="t('ui.gameitem.search', '遊戲道具（輸入名稱或 ID）')"
          @change="onMainChange">
        <el-option v-for="it in mainOptions" :key="it[0]" :label="it[1]" :value="it[0]">
          <span>{{ it[1] }}</span><span class="game-item-id">{{ it[0] }}</span>
        </el-option>
      </el-select>
    </el-col>
    <template v-if="isPet">
      <el-col :span="7">
        <refine-input :class="{ 'game-has-value': g.intimacy > 0 }" :value="g.intimacy || 0" :min="0" :max="1000" :step-by="10" prefix=""
            :disabled="!g.id" :title="t('ui.gameitem.intimacy', '親密度')" @change="onIntimacy"></refine-input>
      </el-col>
      <el-col :span="5" class="game-item-pet-stage" :title="t('ui.gameitem.intimacy', '親密度')">{{ g.id ? petStage : '' }}</el-col>
    </template>
    <el-col v-else :span="7">
      <refine-input :class="{ 'game-has-value': g.refine > 0 }" :value="g.refine" :min="0" :max="isRune ? Math.max(15, g.refine) : 20"
          :title="isRune ? t('ui.gameitem.runerefine', '石碑精煉') : t('ui.gameitem.refine', '精煉')"
          @change="onRefine"></refine-input>
    </el-col>
  </el-row>
  <el-row v-if="gradeVisible" :gutter="4" type="flex" align="middle" class="effectline">
    <el-col :span="8" style="text-align:right">{{ t('ui.gameitem.grade', '階級') }}</el-col>
    <el-col :span="16">
      <el-select :value="g.grade" size="small" style="width:100%" @change="onGrade">
        <el-option v-for="(n, i) in ['-', 'D', 'C', 'B', 'A']" :key="i" :label="n" :value="i"></el-option>
      </el-select>
    </el-col>
  </el-row>
  <el-row v-if="!isRune && !isPet" :gutter="4" class="game-item-slots">
    <el-col :span="12" v-for="i in [0, 1, 2, 3]" :key="i" class="game-item-with-btn">
      <el-button class="game-item-desc-btn" size="mini" icon="el-icon-document" :disabled="!g.slots[i]"
          :title="t('ui.gameitem.desc', '裝備說明')" @click="$emit('desc', { key: descKey + ':slot' + i, id: g.slots[i], x: $event.clientX, y: $event.clientY })"></el-button>
      <el-select :class="{ 'game-has-value': g.slots[i] }" :value="g.slots[i] || null" filterable clearable size="mini" style="width:100%"
          :filter-method="slotFilter(i)" @visible-change="slotVisible(i, $event)"
          :placeholder="t('ui.gameitem.emptyslot', '空')" :no-data-text="t('ui.gameitem.typetosearch', '輸入名稱或 ID 搜尋')"
          @change="setSlot(i, $event)">
        <el-option v-for="it in slotOptions(i)" :key="it[0]" :label="it[1]" :value="it[0]">
          <span>{{ it[1] }}</span><span class="game-item-id">{{ it[0] }}</span>
        </el-option>
      </el-select>
    </el-col>
  </el-row>
</div>`,
    });

    // 彈藥選擇（只有一個下拉）
    Vue.component('game-ammo-picker', {
        props: {
            value: { type: Object, default: null },
            items: { type: Array, default: () => [] },
            t: { type: Function, required: true },
        },
        data() { return { query: '' }; },
        methods: {
            setQuery(q) { this.query = q; },
            onVisible(open) { if (!open) this.query = ''; },
            onChange(v) { const n = v ? { id: Number(v) } : null; this.$emit('input', n); this.$emit('change', n); },
        },
        computed: {
            allowed() { return this.items.filter(x => x[2].includes(-2)); },
            options() { return filterItems(this.items, this.allowed, this.query, this.value && this.value.id); },
        },
        template: `
<div class="game-item-with-btn">
  <el-button class="game-item-desc-btn" size="mini" icon="el-icon-document" :disabled="!(value && value.id)"
          :title="t('ui.gameitem.desc', '裝備說明')" @click="$emit('desc', { key: 'ammo', id: (value && value.id), x: $event.clientX, y: $event.clientY })"></el-button>
  <el-select :class="{ 'game-has-value': value && value.id }" :value="(value && value.id) || null" filterable clearable size="small" style="width:100%"
      :filter-method="setQuery" @visible-change="onVisible"
      :placeholder="t('ui.gameitem.ammo', '彈藥（遊戲道具）')"
      @change="onChange">
    <el-option v-for="it in options" :key="it[0]" :label="it[1]" :value="it[0]">
      <span>{{ it[1] }}</span><span class="game-item-id">{{ it[0] }}</span>
    </el-option>
  </el-select>
</div>`,
    });

    // 部位下方的「遊戲道具效果」列表（唯讀，精煉/角色狀態改變時由 Worker 重算）
    // rows: [{ label, oper, value, suffix, tagClass }] 或 [{ unmapped: true, text }]
    Vue.component('game-item-effects', {
        props: { rows: { type: Array, default: () => [] } },
        template: `
<div v-if="rows.length" class="game-item-effects">
  <el-row v-for="(r, i) in rows" :key="i" class="effectline" :class="{ 'game-item-set-line': r.set || r.skillHint, 'game-item-from-set': r.fromSet }" :gutter="4" type="flex" align="middle" justify="end">
    <el-col v-if="r.set" :span="24" class="game-item-set-row" :class="{ 'game-item-set-link': r.setId }"
        @click.native="r.setId && $emit('set-click', r.setId)">
      <i class="el-icon-success"></i> {{ r.text }}
    </el-col>
    <el-col v-else-if="r.skillHint" :span="24" class="game-item-skill-hint" :class="{ 'game-item-set-link': r.tree }"
        @click.native="r.tree && $emit('skill-click', r.skill)">
      <i class="el-icon-warning"></i> {{ r.text }}
    </el-col>
    <template v-else-if="!r.unmapped">
      <el-col class="textcenter" style="text-align: right;" :span="14">
        <span class="EffectType" :class="r.tagClass">{{ r.label }}</span>
      </el-col>
      <el-col class="textcenter" :span="2"><span>{{ r.oper }}</span></el-col>
      <el-col class="textcenter effect-value-col" :span="6"><span>{{ r.value }}</span> <span class="effect-suffix">{{ r.suffix }}</span></el-col>
      <el-col :span="2"></el-col>
    </template>
    <el-col v-else-if="r.unmapped" :span="24" class="game-item-unmapped-row">{{ r.text }}</el-col>
  </el-row>
</div>`,
    });

    // 道具說明的一行：^RRGGBB 色碼轉成顏色片段（^000000 = 回到預設顏色），不用 v-html
    function colorSegments(line) {
        const out = [];
        let color = null;
        const parts = String(line).split(/\^([0-9a-fA-F]{6})/);
        for (let i = 0; i < parts.length; i++) {
            if (i % 2 === 1) { color = parts[i].toLowerCase() === '000000' ? null : '#' + parts[i]; continue; }
            if (parts[i]) out.push({ text: parts[i], color });
        }
        return out;
    }

    // 可拖曳的「裝備說明」小視窗（同時可開多個；位置由父層記錄）
    Vue.component('game-item-desc-window', {
        props: {
            name: { type: String, default: '' },
            itemId: { type: Number, default: 0 },
            lines: { type: Array, default: null },     // null = 載入中
            x: { type: Number, default: 100 },
            y: { type: Number, default: 100 },
            z: { type: Number, default: 3000 },
            t: { type: Function, required: true },
        },
        computed: {
            rendered() { return (this.lines || []).map(colorSegments); },
        },
        methods: {
            startDrag(ev) {
                if (ev.target.closest('.game-desc-close')) return;
                const p = ev.touches ? ev.touches[0] : ev;
                const ox = p.clientX - this.x, oy = p.clientY - this.y;
                this.$emit('focus');
                const move = (e) => {
                    const q = e.touches ? e.touches[0] : e;
                    const nx = Math.min(Math.max(q.clientX - ox, 0), window.innerWidth - 80);
                    const ny = Math.min(Math.max(q.clientY - oy, 0), window.innerHeight - 40);
                    this.$emit('move', { x: nx, y: ny });
                    if (e.cancelable) e.preventDefault();
                };
                const up = () => {
                    window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
                    window.removeEventListener('touchmove', move); window.removeEventListener('touchend', up);
                };
                window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
                window.addEventListener('touchmove', move, { passive: false }); window.addEventListener('touchend', up);
                if (ev.cancelable) ev.preventDefault();
            },
        },
        template: `
<div class="game-desc-window" :style="{ left: x + 'px', top: y + 'px', zIndex: z }" @mousedown="$emit('focus')">
  <div class="game-desc-header" @mousedown="startDrag" @touchstart="startDrag">
    <span class="game-desc-title">{{ name }} <span class="game-item-id">{{ itemId }}</span></span>
    <i class="el-icon-close game-desc-close" @click="$emit('close')"></i>
  </div>
  <div class="game-desc-body">
    <div v-if="lines === null" class="game-desc-loading">{{ t('ui.common.loading', '載入中…') }}</div>
    <div v-else-if="!lines.length" class="game-desc-loading">{{ t('ui.gameitem.nodesc', '沒有說明') }}</div>
    <div v-for="(segs, i) in rendered" :key="i" class="game-desc-line">
      <span v-for="(s, j) in segs" :key="j" :style="s.color ? { color: s.color } : null">{{ s.text }}</span>
    </div>
  </div>
</div>`,
    });

    // 主手/副手選了遊戲道具後的「武器資訊卡」（唯讀；數值都從道具資料讀出來，不再手動輸入）
    // info: { kind: 'weapon' | 'shield', typeLabel, elementLabel, level, refine, atk, matk,
    //         refineAtk, refineMatk, ammoLabel, ammoName, ammoAtk, weight, showSizeTable }
    // info.manual = true：開遊戲道具但沒選遊戲武器、用手動武器設定時，同一張卡片前面多一個「手動輸入」tag（點了開手動輸入視窗）
    Vue.component('game-weapon-card', {
        props: {
            info: { type: Object, required: true },
            t: { type: Function, required: true },
        },
        computed: {
            stats() {
                const i = this.info, t = this.t, out = [];
                if (i.kind === 'weapon') {
                    out.push({ label: t('ui.equip.weaponatk', '武器ATK'), value: i.atk });
                    out.push({ label: t('ui.equip.weaponmatk', '武器MATK'), value: i.matk });
                    out.push({ label: t('ui.gameitem.refineatk', '精煉ATK'), value: i.refineAtk });
                    out.push({ label: t('ui.gameitem.refinematk', '精煉MATK'), value: i.refineMatk });
                    if (i.overRefine !== undefined) out.push({ label: t('ui.equip.overrefineatkmatk', '過度精鍊Atk / Matk'), value: i.overRefine });
                    if (i.ammoLabel) out.push({ label: i.ammoLabel, value: i.ammoAtk, sub: i.ammoName });
                }
                out.push({ label: i.kind === 'shield' ? t('ui.equip.shieldweight', '盾牌重量') : t('ui.equip.weaponweight', '武器重量'), value: i.weight });
                return out;
            },
        },
        template: `
<div class="game-weapon-card">
  <div class="gwc-head">
    <div class="gwc-tags">
      <span v-if="info.manual" class="gwc-chip gwc-chip-manual" @click="$emit('manual-click')">{{ t('ui.equip.manualinput', '手動輸入') }}</span>
      <span class="gwc-chip gwc-chip-type">{{ info.typeLabel }}</span>
      <span v-if="info.elementLabel" class="gwc-chip">{{ info.elementLabel }}</span>
      <span v-if="info.level" class="gwc-chip">Lv {{ info.level }}</span>
      <span v-if="info.gradeLabel" class="gwc-chip">{{ t('ui.gameitem.grade', '階級') }} {{ info.gradeLabel }}</span>
    </div>
    <div class="gwc-refine" :class="{ 'gwc-refine-zero': !info.refine }">+{{ info.refine || 0 }}</div>
  </div>
  <div class="gwc-grid">
    <div v-for="(s, i) in stats" :key="i" class="gwc-stat">
      <div class="gwc-stat-label">{{ s.label }}</div>
      <div class="gwc-stat-value">{{ s.value }}</div>
      <div v-if="s.sub" class="gwc-stat-sub">{{ s.sub }}</div>
    </div>
  </div>
  <div v-if="info.showSizeTable" class="gwc-foot">
    <el-button size="mini" type="success" round plain @click="$emit('size-table')">{{ t('ui.equip.weaponsizetable', '武器懲罰表') }}</el-button>
  </div>
</div>`,
    });

    // 以串流讀取 JSON，回報下載進度 onProgress(已收位元組, 預估總位元組)。
    // 伺服器有壓縮時 Content-Length 是壓縮後大小，串流拿到的是解壓後位元組，所以總量乘上預估壓縮比、完成前最多到 99%。
    async function fetchJsonWithProgress(url, onProgress) {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const len = Number(res.headers.get('content-length')) || 0;
        const encoded = !!res.headers.get('content-encoding');
        if (!res.body || !res.body.getReader || !len) {
            const json = await res.json();
            onProgress(1, 1);
            return json;
        }
        const total = encoded ? len * 6 : len;
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        onProgress(0, total);
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            got += value.length;
            onProgress(Math.min(got, total * 0.99), total);
        }
        const json = await new Response(new Blob(chunks)).json();
        onProgress(total, total);
        return json;
    }

    // 資料載入進度（細進度條；每列：名稱、說明、百分比或打勾）
    // rows: [{ key, label, sub, progress: 0~1 | null(不確定進度), done, error }]
    Vue.component('game-data-loader', {
        props: {
            rows: { type: Array, default: () => [] },
            leaving: { type: Boolean, default: false },
            t: { type: Function, required: true },
            centered: { type: Boolean, default: false },   // 開頁時的全畫面置中版本
            title: { type: String, default: '' },
            subtitle: { type: String, default: '' },
            // 右側走路剪影用哪組職業（js/loader_runner_data.js）：'zero' 進階二轉、'ro' 四轉；空字串 = 不顯示
            runnerSet: { type: String, default: '' },
        },
        data() { return { runnerSeed: Math.random(), runnerFrame: 0 }; },
        computed: {
            doneCount() { return this.rows.filter(r => r.done || r.error).length; },
            allDone() { return this.rows.length > 0 && this.doneCount === this.rows.length; },
            // 開頁隨機挑一隻；isZeroMode 稍後才決定，所以用固定的亂數種子在清單變了時重算
            runner() {
                const list = (window.LOADER_RUNNERS || {})[this.runnerSet];
                return list && list.length ? list[Math.floor(this.runnerSeed * list.length)] : null;
            },
            runnerStyle() {
                const r = this.runner;
                const url = `url("${r.src}")`;
                return { width: r.w + 'px', height: r.h + 'px', WebkitMaskImage: url, maskImage: url,
                         WebkitMaskSize: `${r.w * r.n}px ${r.h}px`, maskSize: `${r.w * r.n}px ${r.h}px`,
                         WebkitMaskPosition: `${-this.runnerFrame * r.w}px 0`, maskPosition: `${-this.runnerFrame * r.w}px 0` };
            },
        },
        mounted() {
            // 依 .act 的每幀時間換幀；全部載完就停在第 0 幀（站姿）。
            // 刻意不看 prefers-reduced-motion：很多人是為了效能關掉 Windows 動畫，這隻小角色負擔幾乎為零，使用者要求一律會動。
            const step = () => {
                const r = this.runner;
                if (r && !this.allDone) this.runnerFrame = (this.runnerFrame + 1) % r.n;
                else this.runnerFrame = 0;
                this._runnerTimer = setTimeout(step, r ? r.delay : 100);
            };
            if (this.centered) this._runnerTimer = setTimeout(step, 100);
        },
        beforeDestroy() { clearTimeout(this._runnerTimer); },
        template: `
<div :class="centered ? ['gdl-overlay', { 'gdl-leaving': leaving }] : null">
<div class="game-data-loader" :class="{ 'gdl-leaving': leaving && !centered, 'gdl-centered': centered, 'gdl-has-runner': centered && runner }">
  <div v-if="centered" class="gdl-title">
    <span>{{ title }}</span><span class="gdl-title-sub">{{ subtitle }}</span>
    <span class="gdl-count">{{ doneCount }} / {{ rows.length }}</span>
  </div>
  <div :class="{ 'gdl-body': centered && runner }">
  <div class="gdl-rows">
  <div v-for="r in rows" :key="r.key" class="gdl-row" :class="{ 'gdl-done': r.done, 'gdl-error': r.error }">
    <div class="gdl-line">
      <span class="gdl-label">{{ t('ui.gameitem.loading', '載入') }} <b>{{ r.labelKey ? t(r.labelKey, r.label) : r.label }}</b><span class="gdl-sub">{{ r.sub }}</span></span>
      <span class="gdl-status">
        <i v-if="r.error" class="el-icon-circle-close"></i>
        <i v-else-if="r.done" class="el-icon-circle-check"></i>
        <template v-else-if="r.progress !== null">{{ Math.floor(r.progress * 100) }}%</template>
      </span>
    </div>
    <div class="gdl-track">
      <div v-if="r.progress === null && !r.done && !r.error" class="gdl-bar gdl-indeterminate"></div>
      <div v-else class="gdl-bar" :style="{ width: ((r.done ? 1 : (r.progress || 0)) * 100) + '%' }"></div>
    </div>
  </div>
  </div>
  <div v-if="centered && runner" class="gdl-runner" :style="runnerStyle" aria-hidden="true"></div>
  </div>
</div>
</div>`,
    });

    // 「裝備查詢」：搜尋道具（不含服飾），每筆可開說明、「穿上」；另外列出搜到的道具所屬的套裝，可整套穿上。
    // 套裝組成在 Worker（/equip-sets），前端不存套裝資料。
    Vue.component('game-item-search-dialog', {
        props: {
            visible: { type: Boolean, default: false },
            items: { type: Array, default: () => [] },
            t: { type: Function, required: true },
            version: { type: String, default: '' },
            apiBaseUrl: { type: String, default: '' },
            itemName: { type: Function, required: true },
            cardParts: { type: Function, required: true },
            partOptions: { type: Function, required: true },
            partLabel: { type: Function, required: true },
            descReady: { type: Boolean, default: false },   // 道具說明載入後才知道卡片部位
        },
        data() { return { query: '', sets: [], setLoading: false }; },
        computed: {
            results() {
                const q = this.query.trim();
                if (!q) return [];
                const pool = this.items.filter(x => !isCostumeItem(x) && !isNameOnly(x));
                let list = pool.filter(x => !isLowerDup(x) && itemMatch(x, q));
                // 純數字：id 開頭符合的優先，再接名稱含這串數字的（「貝思波核心01」）
                if (/^\d+$/.test(q)) {
                    const ids = pool.filter(x => String(x[0]).startsWith(q));
                    const seen = new Set(ids);
                    list = ids.concat(list.filter(x => !seen.has(x)));
                }
                return list.slice(0, 80);
            },
        },
        watch: {
            results(list) {
                clearTimeout(this._timer);
                const ids = list.map(x => x[0]);
                if (!ids.length) { this.sets = []; return; }
                this._timer = setTimeout(() => this.loadSets(ids), 250);
            },
            visible(v) { if (v) this.$emit('need-desc'); if (v) this.$nextTick(() => { const el = this.$refs.input; if (el) el.focus(); }); },
        },
        methods: {
            async loadSets(ids) {
                const token = (this._token = (this._token || 0) + 1);
                this.setLoading = true;
                try {
                    const res = await fetch(this.apiBaseUrl + '/equip-sets', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ version: this.version, ids }),
                    });
                    const json = await res.json();
                    if (token === this._token) this.sets = (json && json.sets) || [];
                } catch (e) {
                    if (token === this._token) this.sets = [];
                } finally {
                    if (token === this._token) this.setLoading = false;
                }
            },
            slotText(it) {
                const parts = this.autoParts(it);
                return slotText(it) + (parts.length ? ' → ' + parts.map(p => this.partLabel(p)).join(' / ') : '');
            },
            isCard(it) { return it[2].includes(-1); },
            autoParts(it) { return this.isCard(it) && this.descReady ? this.cardParts(it[0]) : []; },
            // 看不出部位的附魔：按鈕改成選部位
            needPick(it) { return this.isCard(it) && this.descReady && !this.autoParts(it).length; },
            desc(ev, id) { this.$emit('desc', { key: 'item:' + id, id, x: ev.clientX, y: ev.clientY }); },
            close() { this.$emit('update:visible', false); },
        },
        template: `
<el-dialog :visible="visible" @update:visible="v => $emit('update:visible', v)" width="620px" top="8vh" append-to-body
    custom-class="game-search-dialog" :title="t('ui.gameitem.searchtitle', '裝備查詢')" @close="close">
  <el-input ref="input" v-model="query" clearable prefix-icon="el-icon-search"
      :placeholder="t('ui.gameitem.searchph', '輸入裝備名稱或 ID（不含服飾）')"></el-input>
  <div class="gs-list">
    <div v-if="query.trim() && !results.length" class="gs-empty">{{ t('ui.gameitem.noresult', '找不到符合的裝備') }}</div>
    <div v-for="it in results" :key="it[0]" class="gs-row">
      <el-button class="game-item-desc-btn" size="mini" icon="el-icon-document" :title="t('ui.gameitem.desc', '裝備說明')" @click="desc($event, it[0])"></el-button>
      <span class="gs-name">{{ it[1] }}</span>
      <span class="game-item-id">{{ it[0] }}</span>
      <span class="gs-slot">{{ slotText(it) }}</span>
      <el-dropdown v-if="needPick(it)" trigger="click" @command="pi => $emit('equip-to', it[0], pi)">
        <el-button size="mini" type="primary" plain :title="t('ui.gameitem.pickpart', '選擇要插的部位')">{{ t('ui.gameitem.wear', '穿上') }}<i class="el-icon-arrow-down el-icon--right"></i></el-button>
        <el-dropdown-menu slot="dropdown" class="themed-scrollbar gs-part-menu">
          <el-dropdown-item v-for="o in partOptions()" :key="o.pi" :command="o.pi" :disabled="o.disabled">{{ o.label }}<span v-if="o.item" class="gs-part-item">{{ o.item }}</span></el-dropdown-item>
        </el-dropdown-menu>
      </el-dropdown>
      <el-button v-else size="mini" type="primary" plain @click="$emit('equip', [it[0]])">{{ t('ui.gameitem.wear', '穿上') }}</el-button>
    </div>
    <template v-if="sets.length">
      <div class="gs-section">{{ t('ui.gameitem.setarea', '套裝效果') }}<i v-if="setLoading" class="el-icon-loading"></i></div>
      <div v-for="s in sets" :key="'s' + s.id" class="gs-row gs-set-row">
        <i class="el-icon-success gs-set-icon"></i>
        <span class="gs-name gs-set-members">
          <span v-for="(id, i) in s.items" :key="i" class="gs-member" @click="desc($event, id)">{{ itemName(id) }}</span>
        </span>
        <el-button size="mini" type="success" plain @click="$emit('equip', s.items)">{{ t('ui.gameitem.wearset', '整套穿上') }}</el-button>
      </div>
    </template>
  </div>
</el-dialog>`,
    });


    // ===== 使用者上傳的 iteminfo（只存在自己瀏覽器的 IndexedDB，不會上傳到任何伺服器）=====
    // 紀錄：{ version, fileName, uploadedAt, count, names: [[id, name]...], desc: { id: [行] } }
    const UII_DB = 'ROCalculator_UserItemInfo', UII_STORE = 'iteminfo';
    function uiiOpen() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) { reject(new Error('瀏覽器不支援 IndexedDB')); return; }
            const req = indexedDB.open(UII_DB, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(UII_STORE, { keyPath: 'version' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }
    function uiiTx(mode, fn) {
        return uiiOpen().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(UII_STORE, mode);
            const req = fn(tx.objectStore(UII_STORE));
            tx.oncomplete = () => { db.close(); resolve(req && req.result); };
            tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
        }));
    }
    const userItemInfo = {
        get: (v) => uiiTx('readonly', st => st.get(v)).catch(() => undefined),
        put: (rec) => uiiTx('readwrite', st => st.put(rec)),
        remove: (v) => uiiTx('readwrite', st => st.delete(v)),
        // 解析上傳的 .lub → 紀錄（只取名稱清單裡有的道具，也就是裝備/卡片/附魔）
        async fromFile(version, file, baseList) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const { items } = window.Lua51Bytecode.readItemInfo(bytes);
            const names = [], desc = {};
            baseList.forEach(([id]) => {
                const it = items.get(id);
                if (!it) return;
                names.push([id, it.name]);
                if (it.lines.length) desc[id] = it.lines;
            });
            if (!names.length) throw new Error('檔案裡沒有任何本版本的裝備，請確認選的是 iteminfo_xxXX.lub');
            return { version, fileName: file.name, uploadedAt: new Date().toISOString(), count: names.length, names, desc };
        },
        // 名稱/說明以上傳的為準；部位、階級等欄位仍用網站英文版的（分類是從英文說明解析的）
        merge(list, desc, rec) {
            if (!rec) return { list, desc };
            const nameOf = new Map(rec.names);
            return {
                list: list.map(x => (nameOf.has(x[0]) ? [x[0], nameOf.get(x[0])].concat(x.slice(2)) : x)),
                desc: Object.assign({}, desc, rec.desc),
            };
        },
    };

    // 給其他功能用的道具搜尋（自動配裝的排除清單…）：純數字 = id 開頭符合的優先、再接名稱含這串數字的；
    // 文字 = 名稱（含搜尋別名）。沒有能力效果的附魔、同名較低洞數的不列
    function searchItems(items, query, limit) {
        const q = (query || '').trim();
        if (!q) return [];
        const pool = (items || []).filter(x => !isNameOnly(x) && !isLowerDup(x));
        let list = pool.filter(x => itemMatch(x, q));
        if (/^\d+$/.test(q)) {
            const ids = pool.filter(x => String(x[0]).startsWith(q));
            const seen = new Set(ids);
            list = ids.concat(list.filter(x => !seen.has(x)));
        }
        return list.slice(0, limit || 50);
    }

    window.GameEquip = {
        GAME_ITEM_VERSIONS, USER_ITEMINFO_VERSIONS, userItemInfo, ALL_VERSIONS, PART_GAME_SLOT, PET_SLOT, PET_INTIMACY_MAX, petRelation, petRelationText, WEAPON_TYPE_BY_NUM, JOB_IDS,
        jobIdOf, emptyGameItem, normalizeGameItem, runeMaskCount, fetchJsonWithProgress, isCostumeItem, itemHasGrade,
        applyNameSuffix,
        occupySlots,
        cardParts,
        searchItems, slotText,
    };
})();
