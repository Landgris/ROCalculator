/*
 * 分享連結 v2 的精簡格式：快照（buildAllSetSnapshot）⇄ 短資料。
 *
 * 原則：計算機自己查得到的都不存——遊戲道具、敵人、技能只存 ID，手改過的地方另外記差異；
 * 詞條用官方詞條代號（跟 ROHuginn 同一套，CharImport.optionEffect），官方沒有的才用 ShareDict.effects 的編號。
 * 固定順序清單在 js/share_dict.js（只能往後加）；這裡的 DEF_* 預設值和 *_KEYS 順序也不可更動（只能往後加）。
 */
(function () {
    const STATUS_KEYS = ['classid', 'Level', 'JOBLevel', 'Transcendent', 'UseJobMaxPoint', 'JobMaxPointType', 'AspdFormula',
        'STR', 'AGI', 'VIT', 'INT', 'DEX', 'LUK', 'POW', 'STA', 'WIS', 'SPL', 'CON', 'CRT', 'HP', 'SP', 'MHP', 'MSP'];
    const DEF_OPTION = { AttackElementalIdx: 0, ElementalPercent: 100, WeaponMasteryATKInput: 0, WeaponMasteryATK: 0, CarWeight: 10500 };
    const WEAPON_NUMS = ['ATK', 'MATK', 'refinelevel', 'ArrowATK', 'BulletATK', 'Weight'];
    const SUB_NUMS = ['ATK', 'MATK', 'refinelevel', 'ShieldWeight'];
    // 使用者可以在面板上改的技能欄位（其餘是技能資料本身或自動算出來的）
    const SKILL_EDIT_KEYS = ['name', 'level', 'formula', 'formula2', 'hitnumber', 'DamageTypeIdx', 'FCT', 'VCT', 'CD', 'GCD',
        'magicRate', 'magicElement', 'ranged', 'critical', 'cannon', 'cart', 'halfcri', 'ignoreRES', 'laterranged', 'transWeaponDEF', 'Note'];
    const AUTO_FLAG = { ranged: ['rangedFormula', 'rangedByWeaponType'], critical: ['criticalFormula'], transWeaponDEF: ['transWeaponDEFFormula'] };

    const clone = x => JSON.parse(JSON.stringify(x));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);

    function trim(a) {
        while (a.length && (a[a.length - 1] === 0 || a[a.length - 1] === '' || a[a.length - 1] == null)) a.pop();
        return a;
    }

    function diff(base, obj, skip) {
        const out = {};
        Object.keys(obj || {}).forEach(k => {
            if (skip && skip.includes(k)) return;
            if (!same(obj[k], base[k])) out[k] = obj[k];
        });
        return out;
    }

    // 手改過的技能欄位：base = 剛載入時的技能
    function skillEdits(base, skill) {
        const out = {};
        if (!base || base.id !== skill.id) return out;
        SKILL_EDIT_KEYS.forEach(k => {
            if (AUTO_FLAG[k] && AUTO_FLAG[k].some(f => skill[f] != null)) return;
            if (skill[k] !== undefined && !same(skill[k], base[k])) out[k] = skill[k];
        });
        return out;
    }

    function pickSkillEdits(edit) {
        const out = {};
        if (isObj(edit)) SKILL_EDIT_KEYS.forEach(k => { if (Object.prototype.hasOwnProperty.call(edit, k)) out[k] = edit[k]; });
        return out;
    }

    // ---------- 詞條 ----------
    let optMap = null;
    function optionOf(id, target, value) {
        if (!optMap) {
            optMap = new Map();
            for (let o = 1; o <= 400; o++) {
                const e = CharImport.optionEffect(o, 1);
                const k = e && e.id + '|' + (e.targetId || '');
                if (e && !optMap.has(k)) optMap.set(k, o);
            }
        }
        const o = optMap.get(id + '|' + target);
        if (!o) return null;
        const v = [value, -value].find(x => CharImport.optionEffect(o, x).value === value);
        return v === undefined ? null : [o, v];
    }

    // 效果列 → 平的 [代號, 數值, …]；有額外資訊的那一列是子陣列 [代號, 數值, 對象, 旗標]
    // 代號 > 0 = 官方詞條；< 0 = -(ShareDict.effects 編號 + 1)；字串 = 清單沒有的效果 id。旗標 1 = 停用
    function packEffects(list) {
        const out = [];
        (list || []).forEach(e => {
            if (!e || !e.EffectType) return;
            const value = Number(e.EffectNumber) || 0;
            // 低位仍為停用旗標，額外欄號只在隨機詞條有空欄時使用。
            const flag = (e.Enable ? 0 : 1) | (Number.isInteger(e.affixLine) && e.affixLine > 0 && e.affixLine < 5 ? e.affixLine << 1 : 0);
            const target = e.targetId == null ? '' : String(e.targetId);
            const opt = optionOf(e.EffectType.id, target, value);
            const i = ShareDict.effects.indexOf(e.EffectType.id);
            const row = opt ? [opt[0], opt[1], '', flag] : [i < 0 ? e.EffectType.id : -i - 1, value, target, flag];
            if (row[2] || row[3]) out.push(row[3] ? row : row.slice(0, 3));
            else out.push(row[0], row[1]);
        });
        return out;
    }

    function unpackEffects(vm, a) {
        const out = [];
        const add = (id, value, target, flag) => {
            if (!vm.effecttypelist.some(x => x.id === id)) return;
            const r = { EffectNumber: value, EffectType: { id }, Enable: !(flag & 1), targetId: vm.normalizeTargetId(target) };
            if (flag >= 2 && flag < 10) r.affixLine = flag >> 1;
            out.push(r);
        };
        for (let i = 0; i < a.length; i++) {
            const row = Array.isArray(a[i]) ? a[i] : [a[i], a[++i]];
            const code = row[0], value = Number(row[1]) || 0, target = row[2] ? String(row[2]) : null, flag = Number(row[3]) || 0;
            if (typeof code === 'string') add(code, value, target, flag);
            else if (code < 0) add(ShareDict.effects[-code - 1], value, target, flag);
            else {
                const e = CharImport.optionEffect(code, value);
                if (e) add(e.id, e.value, e.targetId, flag);
            }
        }
        return out;
    }

    // ---------- 技能樹配點 ----------
    function lineOf(vm, classid) {
        const ds = vm.isZeroMode ? 'zero' : 'standard';
        const line = SkillTreeData.DATASETS[ds].lineage.find(l => l.finalClass === classid);
        return { ds, stages: line ? line.stages : [] };
    }

    const treeIds = (ds, p) => (ShareDict.tree[ds][p] || '').split(' ');

    // 每頁一段字串，一個技能一個字（36 進位等級），結尾的 0 省略；清單沒有的技能另外列 [頁, 技能, 等級]
    function packTree(vm, classid, tree) {
        const { ds, stages } = lineOf(vm, classid);
        const extra = [];
        const pages = stages.map((p, pi) => {
            const lv = tree[p] || {};
            const ids = treeIds(ds, p);
            Object.keys(lv).forEach(k => { if (!ids.includes(k) && lv[k] > 0) extra.push(pi, k, lv[k]); });
            return ids.map(k => Math.max(0, Math.min(35, Number(lv[k]) || 0)).toString(36)).join('').replace(/0+$/, '');
        });
        return [pages.join('.')].concat(extra);
    }

    function unpackTree(vm, classid, a) {
        const { ds, stages } = lineOf(vm, classid);
        const pages = String(a[0] || '').split('.');
        const tree = {};
        stages.forEach((p, pi) => {
            tree[p] = {};
            const ids = treeIds(ds, p);
            [...(pages[pi] || '')].forEach((ch, i) => {
                const lv = parseInt(ch, 36) || 0;
                if (lv > 0 && ids[i]) tree[p][ids[i]] = lv;
            });
        });
        for (let i = 1; i + 2 < a.length; i += 3) {
            const p = stages[a[i]], lv = Number(a[i + 2]) || 0;
            if (p && /^[A-Z][A-Z0-9_]*$/.test(a[i + 1]) && lv > 0) tree[p][a[i + 1]] = Math.min(35, lv);
        }
        return tree;
    }

    // ---------- 敵人 / 技能 ----------
    function enemyBase(vm, id) {
        const hit = vm.enemylist.find(x => x.id === id && !x.isCustom) || null;
        const base = vm.fillEnemyReduceDefaults(clone(hit || vm.enemylist[0]));
        if (base.leveltype == null) base.leveltype = 0;
        if (base.race == null) base.race = 0;
        return { hit: !!hit, base };
    }

    function dbSkill(vm, id) {
        const hit = vm.DefaultDB_Skill.find(x => x.skill.id === id);
        return hit ? hit.skill : null;
    }

    // ---------- 整份 ----------
    function pack(vm, s) {
        const c = {};
        const st = s.Status || {};
        c.t = STATUS_KEYS.map(k => (typeof st[k] === 'boolean' ? Number(st[k]) : st[k] == null ? '' : st[k]));
        if (s.Name) c.n = s.Name;

        // 部位：[部位, 道具, 效果, 名稱]；名稱 1 = 跟道具名相同（自動帶入）
        c.e = [];
        (s.Equip || []).forEach((p, pi) => {
            if (!p) return;
            const g = GameEquip.normalizeGameItem(p.gameItem);
            const item = g ? trim([g.id, g.refine, g.grade, ...g.slots, g.runeOpen, g.intimacy || 0, g.runeMask || 0]) : [];
            const eff = packEffects(p.effectlist);
            const name = !p.equipname ? 0 : (g && p.equipname === vm.gameItemName(g.id) ? 1 : p.equipname);
            if (!g && !name && !eff.length) return;
            const row = [pi, item, eff, name];
            if (!name) { row.pop(); if (!eff.length) row.pop(); }
            c.e.push(row);
        });

        // 主手 / 副手是遊戲道具時，武器資料由道具自動帶入；有選彈藥時箭矢 ATK 也是
        const hasItem = pi => { const g = s.Equip && s.Equip[pi] && s.Equip[pi].gameItem; return !!(g && g.id); };
        const hasAmmo = !!(s.GameAmmo && s.GameAmmo.id);
        const w = s.Weapon;
        if (w && w.type) {
            const main = hasItem(0);
            const nums = WEAPON_NUMS.map(k => {
                const ammo = k === 'ArrowATK' || k === 'BulletATK';
                return (ammo ? hasAmmo : main) ? 0 : Number(w[k]) || 0;
            });
            const row = trim((main ? ['', 0, 0] : [w.type.id, (w.level || {}).id || 0, (w.grade || {}).id || 0]).concat(nums));
            if (row.length) c.w = row;
        }
        const u = s.SubWeapon;
        if (u && u.type && u.type.id && !hasItem(1)) {
            c.u = trim([u.type.id, (u.weapontype || {}).id || '', (u.level || {}).id || 0, (u.grade || {}).id || 0]
                .concat(SUB_NUMS.map(k => Number(u[k]) || 0)));
        }
        if (hasAmmo) c.a = s.GameAmmo.id;

        const sk = s.Skill || {};
        // 自訂技能（★）就算跟內建同 ID 也要存完整內容：等級 / 公式 / 延遲都可能跟內建不同
        if (!sk.isCustom && dbSkill(vm, sk.id)) {
            const edit = pickSkillEdits(s.SkillEdit);
            c.s = Object.keys(edit).length ? [sk.id, edit] : sk.id;
        } else c.s = sk;
        const opt = diff(DEF_OPTION, s.SkillOption);
        if (Object.keys(opt).length) c.o = opt;

        const en = s.Enemy || {};
        const eb = enemyBase(vm, en.id);
        const ed = diff(eb.base, en, ['id', 'isCustom']);
        c.m = [eb.hit || typeof en.id === 'number' ? en.id : 0];
        if (Object.keys(ed).length) c.m.push(ed);

        if ((s.Consumable || []).length) c.c = s.Consumable;
        // 輔助技能：編號；有參數的 [編號, 參數…]
        const key = id => { const i = ShareDict.support.indexOf(id); return i < 0 ? id : i; };
        const known = id => ShareDict.support.includes(id) || vm.DefaultDB_SupportSkill.some(x => x.skill.id === id);
        const sup = [];
        (s.SupportSkill || []).forEach(x => {
            if (typeof x === 'string' && known(x)) sup.push([key(x)]);
            else if (sup.length) sup[sup.length - 1].push(x);
        });
        if (sup.length) c.b = sup.map(x => (x.length === 1 ? x[0] : x));
        const lv = [];
        Object.keys(s.SupportSkillLv || {}).forEach(id => lv.push(key(id), s.SupportSkillLv[id]));
        if (lv.length) c.l = lv;

        // HP / SP 基礎值修正：有填才存
        if (Array.isArray(s.HPFix) && Number(s.HPFix[0])) c.h = s.HPFix;
        if (Array.isArray(s.SPFix) && Number(s.SPFix[0])) c.p = s.SPFix;

        if (isObj(s.SkillTree)) c.k = packTree(vm, st.classid, s.SkillTree);
        return c;
    }

    function unpack(vm, c) {
        const s = { Name: c.n ? String(c.n) : '' };
        const st = {};
        STATUS_KEYS.forEach((k, i) => { st[k] = c.t[i] === undefined ? '' : c.t[i]; });
        st.Transcendent = !!st.Transcendent;
        st.UseJobMaxPoint = !!st.UseJobMaxPoint;
        if (!vm.classlist.some(x => x.id === st.classid)) throw new Error('format');
        s.Status = st;

        s.Equip = vm.equipspartlist.map(p => ({ id: p.id, label: p.label, equipname: '', effectlist: [], gameItem: null }));
        (c.e || []).forEach(r => {
            const p = s.Equip[r[0]];
            if (!p) return;
            const it = r[1] || [];
            if (it.length) p.gameItem = GameEquip.normalizeGameItem({ id: it[0], refine: it[1], grade: it[2], slots: it.slice(3, 7), runeOpen: it[7], intimacy: it[8], runeMask: it[9] });
            p.effectlist = unpackEffects(vm, r[2] || []);
            if (r[3] === 1 && p.gameItem) {
                // 名稱清單還沒載入時 gameItemName 只會回 ID，不要把 ID 寫死成備註
                const nm = vm.gameItemName(p.gameItem.id);
                if (nm !== String(p.gameItem.id)) p.equipname = nm;
            }
            else if (typeof r[3] === 'string') p.equipname = r[3];
        });

        const byId = (list, id) => clone(list.find(x => x.id === id) || list[0]);
        s.Weapon = clone(vm.weapon_init);
        if (c.w) {
            if (c.w[0]) {
                s.Weapon.type = byId(vm.weapontypelist, c.w[0]);
                s.Weapon.level = byId(vm.weaponlevellist, c.w[1]);
                s.Weapon.grade = byId(vm.weapongradelist, c.w[2] || 0);
            }
            WEAPON_NUMS.forEach((k, i) => { s.Weapon[k] = Number(c.w[3 + i]) || 0; });
        }
        s.SubWeapon = clone(vm.subweapon_init);
        if (c.u) {
            s.SubWeapon.type = byId(vm.subhandtype, c.u[0]);
            s.SubWeapon.weapontype = byId(vm.weapontypelist, c.u[1]);
            s.SubWeapon.level = byId(vm.weaponlevellist, c.u[2]);
            s.SubWeapon.grade = byId(vm.weapongradelist, c.u[3] || 0);
            SUB_NUMS.forEach((k, i) => { s.SubWeapon[k] = Number(c.u[4 + i]) || 0; });
        }
        s.GameAmmo = c.a ? { id: Number(c.a) } : null;

        if (isObj(c.s)) s.Skill = c.s;
        else {
            const id = Array.isArray(c.s) ? c.s[0] : c.s;
            s.SkillEdit = pickSkillEdits(Array.isArray(c.s) ? c.s[1] : null);
            s.Skill = Object.assign(clone(dbSkill(vm, id) || vm.skill), s.SkillEdit);
        }
        s.SkillName = s.Skill.name || '';
        s.SkillOption = Object.assign({}, DEF_OPTION, isObj(c.o) ? c.o : {});

        const m = c.m || [0];
        s.Enemy = Object.assign(enemyBase(vm, m[0]).base, isObj(m[1]) ? m[1] : {}, { id: m[0] });
        s.EnemyName = s.Enemy.name;

        s.Consumable = c.c || [];
        const idOf = x => (typeof x === 'number' ? ShareDict.support[x] : x);
        s.SupportSkill = [];
        (c.b || []).forEach(x => {
            const row = Array.isArray(x) ? x : [x];
            if (idOf(row[0])) s.SupportSkill.push(idOf(row[0]), ...row.slice(1));
        });
        s.SupportSkillLv = {};
        for (let i = 0; c.l && i + 1 < c.l.length; i += 2) if (idOf(c.l[i])) s.SupportSkillLv[idOf(c.l[i])] = c.l[i + 1];

        const fix = a => (Array.isArray(a) ? [Number(a[0]) || 0, Number(a[1]) || 0, Number(a[2]) || 1] : [0, 0, 1]);
        s.HPFix = fix(c.h);
        s.SPFix = fix(c.p);

        if (Array.isArray(c.k)) s.SkillTree = unpackTree(vm, st.classid, c.k);
        return s;
    }

    window.ShareCompact = { pack, unpack, skillEdits, pickSkillEdits, lineOf };
})();
