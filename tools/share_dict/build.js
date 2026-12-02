/*
 * 產生 js/share_dict.js：分享連結（#share= v2）用的固定順序清單。
 *
 *   node tools/share_dict/build.js        （在 repo 根目錄執行）
 *
 * 只會把新項目加在尾端，既有順序絕不更動——舊連結靠「第幾個」還原，順序一變就全錯位。
 * 更新 data/grf 技能樹、supportskills*.json 或新增效果類型後重跑一次。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '../..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const OUT = path.join(ROOT, 'js/share_dict.js');

global.window = global;
for (const f of ['js/lua_table_parser.js', 'js/skill_tree_data.js']) vm.runInThisContext(read(f));
if (fs.existsSync(OUT)) vm.runInThisContext(fs.readFileSync(OUT, 'utf8'));
const old = global.ShareDict || { effects: [], support: [], tree: {} };

global.fetch = async u => {
    if (!fs.existsSync(u)) return { ok: false, status: 404 };
    return { ok: true, arrayBuffer: async () => fs.readFileSync(u) };
};
console.warn = () => {};
const append = (prev, next) => [...new Set([...(prev || []), ...next])];

(async () => {
    const html = read('index.html');
    const from = html.slice(html.search(/\n\s+effecttypelist: ?\[/));
    const effects = [...from.slice(0, from.indexOf('effectdialogue')).matchAll(/ id: '(\w+)'/g)].map(m => m[1]);
    const support = ['data/supportskills.json', 'data/supportskills_zero.json']
        .flatMap(f => JSON.parse(read(f).replace(/^﻿/, '')).map(x => (x.skill || x).id));
    const tree = {};
    for (const [key, ds] of Object.entries(SkillTreeData.DATASETS)) {
        const data = await SkillTreeData.loadSkillTreeData(path.join(ROOT, 'data', ds.basePath));
        tree[key] = Object.assign({}, old.tree[key]);
        for (const p of new Set(ds.lineage.flatMap(l => l.stages))) {
            tree[key][p] = append((tree[key][p] || '').split(' ').filter(Boolean), (data.skillTreeByJob[p] || []).map(x => x.skid)).join(' ');
        }
    }
    // 官方技能數字 id → 技能代碼（角色匯入用，只收技能樹有的；同一個 id 多個代碼以空白隔開）。
    // 來源在 worker/（不進 git），沒有時沿用舊的
    const skid = Object.assign({}, old.skid);
    const SKID = path.join(ROOT, 'worker/data-src/common/skillid.lua');
    if (fs.existsSync(SKID)) {
        const inTree = new Set(Object.values(tree).flatMap(t => Object.values(t).join(' ').split(' ')));
        const add = (id, n) => { if (inTree.has(n)) skid[id] = append((skid[id] || '').split(' ').filter(Boolean), [n]).join(' '); };
        for (const m of fs.readFileSync(SKID, 'latin1').matchAll(/(\w+)\s*=\s*(\d+)/g)) add(m[2], m[1]);
        add(318, 'BA_FROSTJOKER'); // Zero 技能樹的拼法
    }
    const dict = { effects: append(old.effects, effects), support: append(old.support, support), tree, skid };
    fs.writeFileSync(OUT, '// 由 tools/share_dict/build.js 產生：分享連結用的固定順序清單。只能在尾端新增，不可重排或刪除。\nwindow.ShareDict = '
        + JSON.stringify(dict, null, 1) + ';\n');
    console.log('effects', dict.effects.length, 'support', dict.support.length,
        Object.entries(tree).map(([k, v]) => k + ' ' + Object.keys(v).length + ' pages').join(', '));
})();
