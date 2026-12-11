/*
 * 自訂技能（StoreDB_Skill）的純函式。
 *
 * 一筆自訂技能：{ uuid, skill: { ...技能欄位, isCustom: true, customUuid: uuid, baseId } }
 *   - skill.id     ＝「效果 ID」：裝備的技能增傷 / 獨延 / SP 消耗、技能樹等級、內建特殊處理都用它比對。
 *                    跟內建技能相同 ID 時，行為跟內建一樣（含特殊處理），只是公式 / 等級 / 延遲用自己的。
 *                    空字串 = 未指定，吃不到指定技能的增傷（全技能的仍然吃得到）。
 *   - skill.name   ＝ 顯示名稱（主畫面下拉前面加 ★）。
 *   - customUuid   ＝ 身分：主畫面下拉的 key 是 'custom:<uuid>'，同 ID 的內建版與多個自訂版可以並存。
 *   - baseId       ＝ 從哪個內建技能複製來（排序用：自訂版排在內建版後面）。
 *   - useOfficialDelay：Zero 模式是否依技能等級套官方詠唱 / 延遲（預設 true；手動填延遲的要關掉）。
 *
 * 標準版 / Zero 共用同一份清單（localStorage 'StoreDB_Skill'）。
 * 跟 Vue 狀態有關的（載入、儲存、下拉）在 index.html 的 skill 相關 methods。
 */
(function (global) {
    'use strict';

    var KEY_PREFIX = 'custom:';

    // index.html 裡依 skill.id 寫死特殊處理的技能（自訂技能用這些 ID 會一起繼承，編輯頁提示用）
    var SPECIAL_IDS = [
        'AG_ALL_BLOOM', 'AG_CRYSTAL_IMPACT', 'AG_DESTRUCTIVE_HURRICANE', 'AG_VIOLENT_QUAKE',
        'HN_DOUBLEBOWLINGBASH', 'HN_GROUND_GRAVITATION', 'HN_HELLS_DRIVE', 'HN_JACK_FROST_NOVA',
        'HN_JUPITEL_THUNDER_STORM', 'HN_MEGA_SONIC_BLOW', 'HN_METEOR_STORM_BUSTER', 'HN_NAPALM_VULCAN_STRIKE',
        'HN_SHIELD_CHAIN_RUSH', 'HN_SPIRAL_PIERCE_MAX', 'KO_BAKURETSU', 'KO_HUUMARANKA', 'KO_JYUMONJIKIRI',
        'MS_BOWLINGBASH', 'NJ_BAKUENRYU', 'NJ_HUUJIN', 'NJ_HYOUSENSOU', 'NJ_HYOUSYOURAKU', 'NJ_KAMAITACHI',
        'NJ_KOUENKA', 'RK_DRAGONBREATH', 'RK_STORMBLAST', 'SJ_FALLINGSTAR', 'SJ_FULLMOONKICK', 'SJ_SOLARBURST',
        'SO_SPELLFIST', 'SS_KINRYUUHOU', 'SS_RAIDENPOU', 'SS_REIKETSUHOU', 'SS_SEKIENHOU', 'SU_CN_METEOR',
        'WL_CHAINLIGHTNING'
    ];

    function baseOf(id) { return id ? String(id).split('(')[0] : ''; }

    function isCustom(skill) { return !!(skill && skill.isCustom); }

    // 主畫面下拉 / 清單用的 key
    function keyOf(skill) {
        if (!skill) return '';
        return isCustom(skill) ? KEY_PREFIX + skill.customUuid : (skill.id || '');
    }

    function isCustomKey(key) { return typeof key === 'string' && key.indexOf(KEY_PREFIX) === 0; }

    function hasSpecial(id) { return SPECIAL_IDS.indexOf(baseOf(id)) > -1; }

    // 舊資料補欄位（沿用的內建 ID 直接當效果 ID）。回傳是否有改動（有就要寫回 localStorage）
    function migrateStore(list, uuidFn) {
        var changed = false;
        (list || []).forEach(function (entry) {
            if (!entry || !entry.skill) return;
            if (!entry.uuid) { entry.uuid = uuidFn(); changed = true; }
            var s = entry.skill;
            if (!s.isCustom) { s.isCustom = true; changed = true; }
            if (s.customUuid !== entry.uuid) { s.customUuid = entry.uuid; changed = true; }
            if (s.id == null) { s.id = ''; changed = true; }
            if (s.baseId == null) { s.baseId = s.id || ''; changed = true; }
            if (s.useOfficialDelay == null) { s.useOfficialDelay = true; changed = true; }
        });
        return changed;
    }

    // 自訂技能適用目前職業：class 空白 = 所有職業
    function matchesClass(skill, classid) {
        var cls = String((skill && skill.class) || '').trim();
        if (!cls) return true;
        return cls.split(',').some(function (v) { return v.trim() === classid; });
    }

    // 內建清單 + 自訂清單混排：自訂版接在同 ID（或 baseId）的內建版後面，找不到的放最前面
    function mergeJobList(builtins, customs) {
        var out = builtins.slice();
        var head = [];
        customs.forEach(function (entry) {
            var s = entry.skill;
            var target = baseOf(s.baseId || s.id);
            var at = -1;
            for (var i = out.length - 1; i >= 0; i--) {
                var o = out[i].skill;
                if (baseOf(isCustom(o) ? (o.baseId || o.id) : o.id) === target && target) { at = i; break; }
            }
            if (at > -1) out.splice(at + 1, 0, entry);
            else head.push(entry);
        });
        return head.concat(out);
    }

    // 從技能物件複製成一筆新的自訂技能
    function makeEntry(skill, uuid, clone) {
        var s = clone(skill);
        s.isCustom = true;
        s.customUuid = uuid;
        if (s.baseId == null || s.baseId === '') s.baseId = isCustom(skill) ? (skill.baseId || skill.id || '') : (skill.id || '');
        if (s.useOfficialDelay == null) s.useOfficialDelay = true;
        return { uuid: uuid, skill: s };
    }

    // 技能 ID 搜尋：名稱 / ID 子字串比對（不分大小寫）
    function matchQuery(q, id, name) {
        q = String(q || '').trim().toLowerCase();
        if (!q) return true;
        return String(id || '').toLowerCase().indexOf(q) > -1 || String(name || '').toLowerCase().indexOf(q) > -1;
    }

    global.CustomSkill = {
        KEY_PREFIX: KEY_PREFIX,
        SPECIAL_IDS: SPECIAL_IDS,
        baseOf: baseOf,
        isCustom: isCustom,
        keyOf: keyOf,
        isCustomKey: isCustomKey,
        hasSpecial: hasSpecial,
        migrateStore: migrateStore,
        matchesClass: matchesClass,
        mergeJobList: mergeJobList,
        makeEntry: makeEntry,
        matchQuery: matchQuery
    };
})(window);
