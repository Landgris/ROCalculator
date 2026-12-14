/*
 * 角色資料匯入（ROHuginn → 計算機）。規格：共用 skill `ro-calc-link`（schema.md / transport.md / wear-bits.md / efst-map.md）。
 *
 * 流程：ROHuginn 開 `…/ROCalculator/?zero#rolink=<編碼>` → <head> 的小段程式把 hash 搬進 sessionStorage 並從網址拿掉
 * （不讓 GA / 瀏覽紀錄看到，也避免 base64 裡剛好有 "zero" 被當成 Zero 模式）→ 啟動完成、自動暫存還原後
 * takePending() 取出 → decode() → analyze() 產生預覽 → 使用者勾選 → apply()。
 *
 * 原則：送出端只送遊戲原始數字（wear bit、item_id、EFST、詞條 id），所有「遊戲 → 計算機」的對照都在這個檔案。
 */
(function () {
    const PENDING_KEY = 'ROCalc_PendingRolink';   // 跟 index.html <head> 的那段程式同一個 key
    const HASH_KEY = '#rolink=';
    const PREFIX_CLIP = 'ROLINK:';
    const SNAPSHOT_VERSION = 1;

    // ---------- 編解碼（與 skill scripts/snapshot_codec.mjs 相同） ----------

    function b64urlToBytes(s) {
        s = s.replace(/-/g, '+').replace(/_/g, '/');
        s += '='.repeat((4 - (s.length % 4)) % 4);
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    async function inflate(bytes) {
        const res = new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
        return new Uint8Array(await res.arrayBuffer());
    }

    // 整段網址 / #rolink=… / ROLINK:… / 純編碼 / JSON 都接受
    async function decode(text) {
        text = String(text || '').trim();
        let snap;
        if (text.startsWith('{')) {
            snap = JSON.parse(text);
        } else {
            const h = text.indexOf(HASH_KEY);
            if (h >= 0) text = text.slice(h + HASH_KEY.length);
            else if (text.startsWith(PREFIX_CLIP)) text = text.slice(PREFIX_CLIP.length);
            text = text.trim();
            if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('format');
            snap = JSON.parse(new TextDecoder().decode(await inflate(b64urlToBytes(text))));
        }
        if (!snap || typeof snap.v !== 'number') throw new Error('format');
        if (snap.v > SNAPSHOT_VERSION) throw new Error('newer');
        return snap;
    }

    // <head> 已經把 hash 搬進 sessionStorage；這裡取出並刪掉（只用一次，重新整理不會再匯入）
    function takePending() {
        let text = null;
        try {
            text = sessionStorage.getItem(PENDING_KEY);
            sessionStorage.removeItem(PENDING_KEY);
        } catch (e) { /* 無痕 / 停用 storage */ }
        if (!text && location.hash.startsWith(HASH_KEY)) {
            text = location.hash.slice(HASH_KEY.length);
            try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
        }
        return text || null;
    }

    function hasPending() {
        try { if (sessionStorage.getItem(PENDING_KEY)) return true; } catch (e) {}
        return location.hash.startsWith(HASH_KEY);
    }

    // ---------- 版本 ----------

    const EDITION_LABEL = { twro: 'TwRO', twroz: 'TwROZero', 'roz-global': 'GlobalROZero' };

    // 切到 snapshot 的版本後重新開頁，重開後再匯入（資料先放回 sessionStorage）
    function switchEdition(vm, edition, text) {
        try { sessionStorage.setItem(PENDING_KEY, text); } catch (e) {}
        const url = new URL(location.href);
        url.hash = '';
        if (edition === 'twro') {
            url.searchParams.delete('zero');
        } else {
            url.searchParams.set('zero', '');
            if (vm.settings.zeroRegion !== 'tw') {
                vm.settings.zeroRegion = 'tw';
                vm.saveSettings();
            }
        }
        const next = url.toString().replace(/zero=(?=&|$)/, 'zero');
        if (next === location.href.split('#')[0]) location.reload();
        else location.href = next;
    }

    // ---------- 裝備：wear bit → equipspartlist index（wear-bits.md） ----------
    // 依「主手 → 副手、上 → 中 → 下」排序：一件佔多個 bit（雙手武器 0x22、上中頭 0x300、服飾中下 0x1800）放第一個有的那格
    const WEAR_ORDER = [
        [0x000002, 0], [0x000020, 1],
        [0x000100, 2], [0x000200, 3], [0x000001, 4],
        [0x000010, 5], [0x000004, 6], [0x000040, 7], [0x000080, 8], [0x000008, 9],
        [0x000400, 11], [0x000800, 33], [0x001000, 34], [0x002000, 35],
        [0x010000, 10], [0x020000, 36], [0x040000, 38], [0x080000, 37], [0x100000, 39], [0x200000, 40],
    ];
    const WEAR_AMMO = 0x008000;
    // 石碑 / 寵物不在 equips 裡，走 snap.rune / snap.pet：沒有 key = 不知道 → 匯入時不動這兩格
    const RUNE_PART = 29, PET_PART = 28;

    function partOfWear(wear) {
        for (const [bit, pi] of WEAR_ORDER) if (wear & bit) return pi;
        return -1;
    }

    // 部位 pi 的「詞條」部位（卡片部位在遊戲道具模式改當詞條用，見 index.html cardPartHost）；沒有 = -1
    function affixPartOf(pi) {
        if (pi >= 0 && pi <= 11) return pi + 14;
        if (pi >= 36 && pi <= 40) return pi + 5;   // 影子手套~墜子 → 41~45（同 index.html affixPartIndex）
        return -1;
    }

    // ---------- 詞條（隨機屬性）→ 計算機效果 ----------
    // id 依客戶端 enumvar（Zero / RO 本體相同，253 以後只有 RO 本體有）。
    // 數值方向沿用 Worker effect-map 的慣例：減少延遲 / 詠唱 = 前端正值；SP 消耗減少 = 前端負值。
    const RO_ELEMENT_TO_FE = { 0: 0, 1: 2, 2: 4, 3: 1, 4: 3, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9 };
    const OPT_SIMPLE = {
        1: 'HP', 2: 'SP', 3: 'STR', 4: 'AGI', 5: 'VIT', 6: 'INT', 7: 'DEX', 8: 'LUK',
        9: 'HPPercent', 10: 'SPPercent', 11: 'HPRegenPercent', 12: 'SPRegenPercent',
        13: 'AtkPercent', 14: 'MatkPercent', 15: 'ASPD', 16: 'AspdPercent', 17: 'Atk', 18: 'HIT', 19: 'Matk',
        20: 'DEF', 21: 'MDEF', 22: 'FLEE', 23: 'PerfectFlee', 24: 'Cri',
        164: 'CriDamagePercent', 166: 'RangedDamagePercent', 170: 'VariableCastPercent', 171: 'GCDPercent',
        204: 'WeaponRangedDamagePercent', 219: 'MeleeDamagePercent',
        243: 'POW', 244: 'SPL', 245: 'STA', 246: 'WIS', 247: 'CON', 248: 'CRT', 249: 'PATK', 250: 'SMATK',
        254: 'CRIDR', 255: 'HitAtkDamagePercent',
    };
    // [起始 id, 數量, 效果, 對象種類, 對象起始值]
    const OPT_RANGES = [
        [97, 10, 'RaceAtkPercent', 'race', 0], [107, 10, 'RaceMatkPercent', 'race', 0],
        [127, 10, 'BypassDEFPercent', 'race', 0], [137, 10, 'BypassMDEFPercent', 'race', 0],
        [147, 2, 'LevelAtkPercent', 'level', 0], [151, 2, 'LevelMatkPercent', 'level', 0],
        [153, 2, 'BypassDEFPercent', 'level', 0], [155, 2, 'BypassMDEFPercent', 'level', 0],
        [157, 3, 'SizeAtkPercent', 'size', 0], [187, 3, 'SizeMatkPercent', 'size', 0],
        [208, 2, 'RaceAtkPercent', 'race', 10], [210, 2, 'RaceMatkPercent', 'race', 10],
        [214, 2, 'BypassDEFPercent', 'race', 10], [216, 2, 'BypassMDEFPercent', 'race', 10],
        [221, 10, 'ElementalMagicPercent', 'element', 0],
    ];

    function optionEffect(id, value) {
        if (OPT_SIMPLE[id]) return { id: OPT_SIMPLE[id], targetId: null, value };
        if (id === 172) return { id: 'SPConsume', targetId: null, value: -value };
        if (id === 163) return { id: 'WeaponPerfection', targetId: null, value: 1 };
        if (id === 231) return { id: 'ElementalMagicPercent', targetId: null, value };
        // 37~55 / 57~75 的奇數：對 X 屬性敵人造成的物理 / 魔法傷害（偶數是受到的傷害，前端沒有）
        if (id >= 37 && id <= 55 && id % 2 === 1) return { id: 'ElementalAtkPercent', targetId: 'element:' + RO_ELEMENT_TO_FE[(id - 37) / 2], value };
        if (id >= 57 && id <= 75 && id % 2 === 1) return { id: 'ElementalMatkPercent', targetId: 'element:' + RO_ELEMENT_TO_FE[(id - 57) / 2], value };
        for (const [start, n, eff, kind, base] of OPT_RANGES) {
            if (id < start || id >= start + n) continue;
            const k = id - start + base;
            const target = kind === 'element' ? 'element:' + RO_ELEMENT_TO_FE[k] : kind + ':' + k;
            return { id: eff, targetId: target, value };
        }
        return null;
    }

    // 客戶端 addrandomoptionnametable（台服 Zero；253 以後取 RO 本體）。只用來在預覽顯示沒有對應的詞條
    const OPTION_NAMES = {
        1:"MHP +%d",2:"MSP +%d",3:"STR +%d",4:"AGI +%d",5:"VIT +%d",6:"INT +%d",7:"DEX +%d",8:"LUK +%d",9:"MHP +%d%",10:"MSP +%d%",11:"HP自然恢復速度增加%d%",
        12:"SP自然恢復速度增加%d%",13:"ATK +%d%",14:"MATK +%d%",15:"ASPD +%d",16:"攻擊速度增加(攻擊後延遲減少%d% )",17:"ATK +%d",18:"HIT +%d",19:"MATK +%d",20:"DEF +%d",
        21:"MDEF +%d",22:"FLEE +%d",23:"完全迴避 +%d",24:"CRI +%d",25:"無屬性攻擊抗性增加%d%",26:"水屬性攻擊抗性增加%d%",27:"地屬性攻擊抗性增加%d%",28:"火屬性攻擊抗性增加%d%",29:"風屬性攻擊抗性增加%d%",
        30:"毒屬性攻擊抗性增加%d%",31:"聖屬性攻擊抗性增加%d%",32:"暗屬性攻擊抗性增加%d%",33:"念屬性攻擊抗性增加%d%",34:"不死屬性攻擊抗性增加%d%",35:"所有屬性(不包含無屬性)攻擊抗性增加%d%",36:"從無屬性敵人受到的物理傷害減少%d%",
        37:"對無屬性敵人造成的物理傷害增加%d%",38:"從水屬性敵人受到的物理傷害減少%d%",39:"對水屬性敵人造成的物理傷害增加%d%",40:"從地屬性敵人受到的物理傷害減少%d%",41:"對地屬性敵人造成的物理傷害增加%d%",42:"從火屬性敵人受到的物理傷害減少%d%",
        43:"對火屬性敵人造成的物理傷害增加%d%",44:"從風屬性敵人受到的物理傷害減少%d%",45:"對風屬性敵人造成的物理傷害增加%d%",46:"從毒屬性敵人受到的物理傷害減少%d%",47:"對毒屬性敵人造成的物理傷害增加%d%",48:"從聖屬性敵人受到的物理傷害減少%d%",
        49:"對聖屬性敵人造成的物理傷害增加%d%",50:"從暗屬性敵人受到的物理傷害減少%d%",51:"對暗屬性敵人造成的物理傷害增加%d%",52:"從念屬性敵人受到的物理傷害減少%d%",53:"對念屬性敵人造成的物理傷害增加%d%",54:"從不死屬性敵人受到的物理傷害減少%d%",
        55:"對不死屬性敵人造成的物理傷害增加%d%",56:"從無屬性敵人受到的魔法傷害減少%d%",57:"對無屬性敵人造成的魔法傷害增加%d%",58:"從水屬性敵人受到的魔法傷害減少%d%",59:"對水屬性敵人造成的魔法傷害增加%d%",60:"從地屬性敵人受到的魔法傷害減少%d%",
        61:"對地屬性敵人造成的魔法傷害增加%d%",62:"從火屬性敵人受到的魔法傷害減少%d%",63:"對火屬性敵人造成的魔法傷害增加%d%",64:"從風屬性敵人受到的魔法傷害減少%d%",65:"對風屬性敵人造成的魔法傷害增加%d%",66:"從毒屬性敵人受到的魔法傷害減少%d%",
        67:"對毒屬性敵人造成的魔法傷害增加%d%",68:"從聖屬性敵人受到的魔法傷害減少%d%",69:"對聖屬性敵人造成的魔法傷害增加%d%",70:"從暗屬性敵人受到的魔法傷害減少%d%",71:"對暗屬性敵人造成的魔法傷害增加%d%",72:"從念屬性敵人受到的魔法傷害減少%d%",
        73:"對念屬性敵人造成的魔法傷害增加%d%",74:"從不死屬性敵人受到的魔法傷害減少%d%",75:"對不死屬性敵人造成的魔法傷害增加%d%",76:"在鎧甲上永久附加無屬性",77:"在鎧甲上永久附加水屬性",78:"在鎧甲上永久附加地屬性",79:"在鎧甲上永久附加火屬性",
        80:"在鎧甲上永久附加風屬性",81:"在鎧甲上永久附加毒屬性",82:"在鎧甲上永久附加聖屬性",83:"在鎧甲上永久附加暗屬性",84:"在鎧甲上永久附加念屬性",85:"在鎧甲上永久附加不死屬性",87:"對無型怪物的抗性增加%d%",88:"對不死型怪物的抗性增加%d%",
        89:"對動物型怪物的抗性增加%d%",90:"對植物型怪物的抗性增加%d%",91:"對昆蟲型怪物的抗性增加%d%",92:"對魚貝型怪物的抗性增加%d%",93:"對惡魔型怪物的抗性增加%d%",94:"對人類型怪物的抗性增加%d%",95:"對天使型怪物的抗性增加%d%",
        96:"對龍族怪物的抗性增加%d%",97:"對無型怪物的物理傷害增加%d%",98:"對不死型怪物的物理傷害增加%d%",99:"對動物型怪物的物理傷害增加%d%",100:"對植物型怪物的物理傷害增加%d%",101:"對昆蟲型怪物的物理傷害增加%d%",
        102:"對魚貝型怪物的物理傷害增加%d%",103:"對惡魔型怪物的物理傷害增加%d%",104:"對人類型怪物的物理傷害增加%d%",105:"對天使型怪物的物理傷害增加%d%",106:"對龍族怪物的物理傷害增加%d%",107:"對無型怪物的魔法傷害增加%d%",
        108:"對不死型怪物的魔法傷害增加%d%",109:"對動物型怪物的魔法傷害增加%d%",110:"對植物型怪物的魔法傷害增加%d%",111:"對昆蟲型怪物的魔法傷害增加%d%",112:"對魚貝型怪物的魔法傷害增加%d%",113:"對惡魔型怪物的魔法傷害增加%d%",
        114:"對人類型怪物的魔法傷害增加%d%",115:"對天使型怪物的魔法傷害增加%d%",116:"對龍族怪物的魔法傷害增加%d%",117:"對無型怪物CRI +%d",118:"對不死型怪物CRI +%d",119:"對動物型怪物CRI +%d",120:"對植物型怪物CRI +%d",
        121:"對昆蟲型怪物CRI +%d",122:"對魚貝型怪物CRI +%d",123:"對惡魔型怪物CRI +%d",124:"對人類型怪物CRI +%d",125:"對天使型怪物CRI +%d",126:"對龍族怪物CRI +%d",127:"無視無型怪物的物理防禦力%d%",
        128:"無視不死型怪物的物理防禦力%d%",129:"無視動物型怪物的物理防禦力%d%",130:"無視植物型怪物的物理防禦力%d%",131:"無視昆蟲型怪物的物理防禦力%d%",132:"無視魚貝型怪物的物理防禦力%d%",133:"無視惡魔型怪物的物理防禦力%d%",
        134:"無視人類型怪物的物理防禦力%d%",135:"無視天使型怪物的物理防禦力%d%",136:"無視龍族怪物的物理防禦力%d%",137:"無視無型怪物的魔法防禦力%d%",138:"無視不死型怪物的魔法防禦力%d%",139:"無視動物型怪物的魔法防禦力%d%",
        140:"無視植物型怪物的魔法防禦力%d%",141:"無視昆蟲型怪物的魔法防禦力%d%",142:"無視魚貝型怪物的魔法防禦力%d%",143:"無視惡魔型怪物的魔法防禦力%d%",144:"無視人類型怪物的魔法防禦力%d%",145:"無視天使型怪物的魔法防禦力%d%",
        146:"無視龍族怪物的魔法防禦力%d%",147:"對一般敵人造成的物理傷害增加%d%",148:"對BOSS型怪物造成的物理傷害增加%d%",149:"從一般敵人受到的物理傷害減少%d%",150:"從BOSS型怪物受到的物理傷害減少%d%",151:"對一般敵人造成的魔法傷害增加%d%",
        152:"對BOSS型怪物的魔法傷害增加%d%",153:"無視一般敵人的物理防禦力%d%",154:"無視BOSS型怪物的物理防禦力%d%",155:"無視一般敵人的魔法防禦力%d%",156:"無視BOSS型怪物的魔法防禦力%d%",157:"對小型敵人造成的物理傷害增加%d%",
        158:"對中型敵人造成的物理傷害增加%d%",159:"對大型敵人造成的物理傷害增加%d%",160:"從小型敵人受到的物理傷害減少%d%",161:"從中型敵人受到的物理傷害減少%d%",162:"從大型敵人受到的物理傷害減少%d%",163:"刪除武器的尺寸處罰",
        164:"暴擊傷害增加%d%",165:"受到暴擊傷害減少%d%",166:"遠距離物理傷害增加%d%",167:"遠距離物理傷害減少%d%",168:"治癒量增加%d%",169:"受到治癒量增加%d%",170:"變動詠唱減少%d%",171:"技能後延遲減少%d%",
        172:"技能使用時，SP消耗量減少%d%",175:"在鎧甲上附加無屬性",176:"在鎧甲上附加水屬性",177:"在鎧甲上附加地屬性",178:"在鎧甲上附加火屬性",179:"在鎧甲上附加風屬性",180:"在鎧甲上附加毒屬性",181:"在鎧甲上附加聖屬性",182:"在鎧甲上附加暗屬性",
        183:"在鎧甲上附加念屬性",184:"在鎧甲上附加不死屬性",185:"不可破壞",186:"不可破壞",187:"對小型敵人造成的魔法傷害增加%d%",188:"對中型敵人造成的魔法傷害增加%d%",189:"對大型敵人造成的魔法傷害增加%d%",190:"從小型敵人受到的魔法傷害減少%d%",
        191:"從中型敵人受到的魔法傷害減少%d%",192:"從大型敵人受到的魔法傷害減少%d%",193:"所有屬性攻擊抗性增加%d%",194:"對無型怪物的抗性增加%d%",195:"對不死型怪物的抗性增加%d%",196:"對動物型怪物的抗性增加%d%",197:"對植物型怪物的抗性增加%d%",
        198:"對昆蟲型怪物的抗性增加%d%",199:"對魚貝型怪物的抗性增加%d%",200:"對惡魔型怪物的抗性增加%d%",201:"對人類型怪物的抗性增加%d%",202:"對天使型怪物的抗性增加%d%",203:"對龍族怪物的抗性增加%d%",204:"遠距離武器物理傷害增加%d%",
        205:"遠距離武器物理傷害減少%d%",206:"對人類型玩家的抗性增加%d%",207:"對喵族玩家的抗性增加%d%",208:"對人類型玩家的物理傷害增加%d%",209:"對喵族玩家的物理傷害增加%d%",210:"對人類型玩家的魔法傷害增加%d%",
        211:"對喵族玩家的魔法傷害增加%d%",212:"對人類型玩家CRI +%d",213:"對喵族玩家CRI +%d",214:"無視人類型玩家的物理防禦力%d%",215:"無視喵族玩家的物理防禦力%d%",216:"無視人類型玩家的魔法防禦力%d%",217:"無視喵族玩家的魔法防禦力%d%",
        218:"受到的反射傷害減少%d%",219:"近身物理傷害增加%d%",220:"受到的近身物理傷害減少%d%",221:"無屬性魔法傷害增加%d%",222:"水屬性魔法傷害增加%d%",223:"地屬性魔法傷害增加%d%",224:"火屬性魔法傷害增加%d%",
        225:"風屬性魔法傷害增加%d%",226:"毒屬性魔法傷害增加%d%",227:"聖屬性魔法傷害增加%d%",228:"暗屬性魔法傷害增加%d%",229:"念屬性魔法傷害增加%d%",230:"不死屬性魔法傷害增加%d%",231:"所有屬性魔法傷害增加%d%",
        232:"無型怪物獲得經驗值增加%d%",233:"不死型怪物獲得經驗值增加%d%",234:"動物型怪物獲得經驗值增加%d%",235:"植物型怪物獲得經驗值增加%d%",236:"昆蟲型怪物獲得經驗值增加%d%",237:"魚貝類怪物獲得經驗值增加%d%",
        238:"惡魔型怪物獲得經驗值增加%d%",239:"人類型怪物獲得經驗值增加%d%",240:"天使型怪物獲得經驗值增加%d%",241:"龍族怪物獲得經驗值增加%d%",242:"所有怪物獲得經驗值增加%d%",243:"POW +%d",244:"SPL +%d",245:"STA +%d",
        246:"WIS +%d",247:"CON +%d",248:"CRT +%d",249:"P.ATK +%d",250:"S.MATK +%d",251:"RES +%d",252:"MRES +%d",253:"H.PLUS + %d",254:"C.RATE + %d",
        255:"命中物理傷害 + %d%",256:"受到的命中物理傷害 - %d%"
    };

    function optionText(id, value) {
        const tpl = OPTION_NAMES[id];
        if (!tpl) return '#' + id + ' ' + (value >= 0 ? '+' : '') + value;
        return tpl.indexOf('%d') >= 0 ? tpl.replace('%d', value) : tpl;
    }

    // ---------- Buff：EFST → 計算機支援技能 / 消耗品（efst-map.md） ----------
    // lv：'max' = 最高等級（多半看不出實際等級）；'v1' / 'v2' = 該欄位；函式 = 自訂換算
    const EFST_MAP = {
        12: { skill: 'AL_INCAGI', lv: 'max' },
        10: { skill: 'AL_BLESSING', lv: 'max' },
        15: { skill: 'PR_IMPOSITIO', lv: v => Math.round(v[0] / 5) },   // v1 = ATK 加值 = 5 × 等級
        16: { skill: 'PR_SUFFRAGIUM', lv: 'max' },
        20: { skill: 'PR_MAGNIFICAT', lv: 'max' },
        21: { skill: 'PR_GLORIA', lv: 'max' },
        2: { skill: 'KN_TWOHANDQUICKEN', lv: 'max' },
        68: { skill: 'CR_SPEARQUICKEN', lv: 'max' },
        103: { skill: 'LK_AURABLADE', lv: 'v2' },
        105: { skill: 'LK_CONCENTRATION', lv: 'v2' },
        113: { skill: 'HW_MAGICPOWER', lv: 'max' },
        23: { skill: 'BS_ADRENALINE', lv: 'max' },
        24: { skill: 'BS_WEAPONPERFECT', lv: 'max' },
        118: { skill: 'GN_CARTBOOST', lv: 'max' },
        30: { skill: 'MC_LOUD', lv: 'max' },
        410: { skill: 'SR_RAISINGDRAGON', lv: 'max' },
        70: { skill: 'BA_WHISTLE', lv: 'max' },
        72: { skill: 'BA_POEMBRAGI', lv: 'max' },
        74: { skill: 'DC_HUMMING', lv: 'max' },
        77: { skill: 'DC_SERVICEFORYOU', lv: 'max' },
        393: { skill: 'SC_AUTOSHADOWSPELL', lv: 'max' },
        // 消耗品類：{ consumable: consumables.json 的 id }
        1081: { consumable: 23481 },   // EFST_YGGDRASIL_BLESS 天地樹祝福（客戶端沒有中文名稱）；戰鬥繃帶[活動專用] 同一個狀態
    };
    // 效果相同、計算機只收一種的道具 → 計算機那筆的 id
    const ITEM_ALIASES = {
        105904: 23481,   // 戰鬥繃帶[活動專用] = 天地樹祝福（全能力 +7）
    };
    const EXCLUSIVE_GROUPS = ['Radio1', 'Radio2', 'Radio3', 'TransScroll'];

    function skillLevel(rule, v, sk) {
        let lv = sk.maxlv;
        if (rule === 'v1') lv = v[0];
        else if (rule === 'v2') lv = v[1];
        else if (typeof rule === 'function') lv = rule(v);
        lv = Number(lv) || sk.maxlv;
        return Math.max(1, Math.min(sk.maxlv, lv));
    }

    // ---------- 職業 ----------
    const TIERS = ['2nd', '2nd', '3rd', '3rd', '4th'];
    // 計算機沒有的下位職業 → 最接近的計算機職業（預覽標「近似」）。
    // 忍者看不出性別，一律先放影狼（朧請使用者自己改）
    const NEAR_JOBS = { 24: 'RE', 25: 'KO', 4046: 'SE', 4047: 'SE', 4048: 'SE', 4049: 'SL' };

    // jlv：二轉 Job Lv > 50 = 擴充二轉的職業加成（跟 onLoadAllSetSave 的自動判斷一致）
    function jobOf(jobId, jlv) {
        if (!jobId) return null;
        const fix = j => (j.tier === '2nd' && jlv > 50 ? Object.assign(j, { tier: '2nd_extend' }) : j);
        for (const [classid, row] of Object.entries(GameEquip.JOB_IDS)) {
            const hit = [4, 2, 3, 0, 1].find(i => row[i] === jobId);   // 同一個 id 出現在多個階段時（忍者系等）取這個順序
            if (hit !== undefined) return fix({ classid, tier: TIERS[hit], trans: hit === 1 || hit === 3 });
        }
        if (NEAR_JOBS[jobId]) return fix({ classid: NEAR_JOBS[jobId], tier: '2nd', trans: false, approx: true });
        return null;
    }

    const STAT_KEYS = ['str', 'agi', 'vit', 'int', 'dex', 'luk'];
    const TRAIT_KEYS = ['pow', 'sta', 'wis', 'spl', 'con', 'crt'];

    // ---------- 預覽 ----------

    function effectText(vm, e) {
        const et = vm.effecttypelist.find(x => x.id === e.id) || { id: e.id, label: e.id };
        const label = vm.formatEffectLabelForEffect({ EffectType: et, EffectNumber: e.value, targetId: e.targetId, Enable: true });
        const suffix = et.suffixsymbol || '';
        if (e.id === 'WeaponPerfection') return label;
        return label + ' ' + (e.value >= 0 ? '+' : '') + e.value + suffix;
    }

    function partLabel(vm, pi) {
        const p = vm.equipspartlist[pi];
        return p ? vm.t(p.id, p.label) : String(pi);
    }

    function itemTitle(vm, id, ref, grade) {
        let s = vm.gameItemName(id) || ('#' + id);
        if (ref) s = '+' + ref + ' ' + s;
        if (grade) s += ' [' + ({ 1: 'D', 2: 'C', 3: 'B', 4: 'A' }[grade] || grade) + ']';
        return s;
    }

    // skills [[技能數字 id, 等級]] → 這個職業轉職線各頁的配點；不在技能樹上的（初心者技能等）只列出來
    function analyzeSkills(vm, snap, out) {
        // 有送職業但計算機不認得：不能把技能寫到目前職業的技能樹
        const jobId = out.stats && out.stats.jobId;
        const classid = jobId ? (out.stats.job && out.stats.job.classid) : vm.status.classid;
        const ds = snap.edition === 'twro' ? 'standard' : 'zero';
        const line = SkillTreeData.DATASETS[ds].lineage.find(l => l.finalClass === classid);
        const stages = line ? line.stages : [];
        const tree = {};
        stages.forEach(p => { tree[p] = {}; });
        const unmapped = [];
        let count = 0;
        snap.skills.forEach(row => {
            const id = Number(row && row[0]), lv = Math.min(35, Number(row && row[1]) || 0);
            if (!id || lv <= 0) return;
            const names = (ShareDict.skid[id] || '').split(' ').filter(Boolean);
            for (const p of stages) {
                const hit = names.find(n => (ShareDict.tree[ds][p] || '').split(' ').includes(n));
                if (hit) { tree[p][hit] = lv; count++; return; }
            }
            unmapped.push({ id, text: (names[0] ? vm.getSkillName(names[0]) : '#' + id) + ' Lv' + lv });
        });
        const pages = stages.map(p => {
            const tr = vm.jobTranslations[p];
            const lvs = Object.values(tree[p]);
            return { key: p, label: tr ? tr[vm.uiLocale] || tr.en || tr['zh-TW'] || p : p, skills: lvs.length, levels: lvs.reduce((a, b) => a + b, 0) };
        });
        // 沒有任何對得上的技能：不要動配點
        return { tree: count ? tree : null, pages, count, unmapped };
    }

    // snap.rune / snap.pet → null（沒有 key 或看不懂：不動）| { clear } | { unknown, title } | { id, item, title }
    function analyzeCompanion(vm, snap, key, pi) {
        const v = snap[key];
        const part = partLabel(vm, pi);
        if (v === null) {
            return { pi, part, clear: true, title: key === 'rune'
                ? vm.t('ui.charimport.norune', '沒有穿石碑') : vm.t('ui.charimport.nopet', '沒有帶寵物') };
        }
        const id = v && typeof v === 'object' ? Number(v.id) || 0 : 0;
        if (!id) return null;
        const it = vm.gameItemSlotMap.get(id);
        // 版本不同時手上是別版的道具清單，查不到不算未對應（要先切版本才能匯入）
        if (snap.edition === vm.gameEquipVersion && !(it && it[2].includes(GameEquip.PART_GAME_SLOT[pi]))) {
            return { pi, part, id, unknown: true, title: it ? it[1] : '#' + id };
        }
        if (key === 'rune') {
            // runes = 這個分頁擁有的符文 id（2026-12-14 起，可能沒有）：套用時對照成勾選（要載石碑資料，所以放在 apply）
            return { pi, part, id, item: GameEquip.normalizeGameItem({ id, refine: v.ref, runeOpen: v.open }),
                runes: Array.isArray(v.runes) ? v.runes.map(Number).filter(Boolean) : null,
                title: itemTitle(vm, id, Number(v.ref) || 0),
                detail: vm.t('ui.charimport.runeopen', '{n} 件套').replace('{n}', Number(v.open) || 0) };
        }
        const item = GameEquip.normalizeGameItem({ id, intimacy: v.intimacy });
        return { pi, part, id, item, title: itemTitle(vm, id),
            detail: vm.t('ui.gameitem.intimacy', '親密度') + ' ' + (item.intimacy || 0) + '（' + GameEquip.petRelationText(vm.t, item.intimacy) + '）' };
    }

    function analyze(vm, snap) {
        const out = {
            edition: snap.edition, editionLabel: EDITION_LABEL[snap.edition] || snap.edition,
            current: vm.gameEquipVersion, mismatch: snap.edition !== vm.gameEquipVersion,
            src: snap.src || '', at: snap.at ? new Date(snap.at * 1000) : null,
            name: (snap.char && snap.char.name) || '',
            stats: null, equips: null, buffs: null, skills: null, companions: [],
        };

        // 職業與素質
        if (snap.stats || snap.char) {
            const ch = snap.char || {};
            const job = jobOf(ch.job, ch.jlv || 0);
            const cls = job && vm.classlist.find(c => c.id === job.classid);
            const st = snap.stats || {};
            out.stats = {
                job: cls ? job : null, jobId: ch.job || 0,
                jobLabel: cls
                    ? vm.t(cls.id, cls.label) + (job.approx ? ' ' + vm.t('ui.charimport.approxjob', '（近似：計算機沒有這個職業，用最接近的）') : '')
                    : (ch.job ? vm.t('ui.charimport.unknownjob', '不認得的職業') + ' #' + ch.job : ''),
                blv: ch.blv || 0, jlv: ch.jlv || 0,
                rows: st.base ? STAT_KEYS.map(k => ({ key: k.toUpperCase(), base: st.base[k], bonus: (st.bonus || {})[k] || 0 })) : [],
                traits: st.trait && TRAIT_KEYS.some(k => st.trait[k] || (st.traitBonus || {})[k])
                    ? TRAIT_KEYS.map(k => ({ key: k.toUpperCase(), base: st.trait[k] || 0, bonus: (st.traitBonus || {})[k] || 0 })) : [],
                points: st.points,
            };
        }

        // 技能 → 技能樹配點
        if (Array.isArray(snap.skills)) out.skills = analyzeSkills(vm, snap, out);

        // 裝備
        if (Array.isArray(snap.equips)) {
            const eq = { rows: [], unknown: [], ammo: null };
            const used = new Set();
            snap.equips.forEach(e => {
                if (!e || !e.id) return;
                if (e.wear & WEAR_AMMO) {
                    eq.ammo = { id: e.id, title: itemTitle(vm, e.id), amount: e.amount || 0 };
                    return;
                }
                const pi = partOfWear(e.wear);
                if (pi < 0 || used.has(pi)) {
                    eq.unknown.push({ id: e.id, title: itemTitle(vm, e.id, e.ref, e.grade), wear: '0x' + (e.wear >>> 0).toString(16) });
                    return;
                }
                used.add(pi);
                const slots = (Array.isArray(e.slots) ? e.slots : []).slice(0, 4).map(x => Number(x) || 0);
                while (slots.length < 4) slots.push(0);
                const opts = (e.opts || []).filter(o => o && o[0]).map(o => {
                    const eff = optionEffect(Number(o[0]), Number(o[1]) || 0);
                    return { id: o[0], value: o[1], eff, text: eff ? effectText(vm, eff) : optionText(o[0], o[1]) };
                });
                eq.rows.push({
                    pi, part: partLabel(vm, pi), id: e.id, ref: Number(e.ref) || 0, grade: Number(e.grade) || 0, slots,
                    title: itemTitle(vm, e.id, e.ref, e.grade),
                    slotNames: slots.filter(x => x).map(x => vm.gameItemName(x) || ('#' + x)),
                    opts,
                });
            });
            eq.rows.sort((a, b) => WEAR_ORDER.findIndex(w => w[1] === a.pi) - WEAR_ORDER.findIndex(w => w[1] === b.pi));
            out.equips = eq;
        }

        // 石碑、寵物（跟 equips 有沒有資料無關）
        out.companions = [analyzeCompanion(vm, snap, 'rune', RUNE_PART), analyzeCompanion(vm, snap, 'pet', PET_PART)].filter(Boolean);

        // Buff
        if (Array.isArray(snap.buffs)) {
            const bf = { mapped: [], unmapped: [] };
            const seen = new Set();
            snap.buffs.forEach(b => {
                if (!b || !b.efst) return;
                const v = Array.isArray(b.v) ? b.v : [0, 0, 0];
                const name = b.name || ('EFST ' + b.efst);
                const rule = EFST_MAP[b.efst];
                if (rule && rule.skill) {
                    const row = vm.DefaultDB_SupportSkill.find(x => x.skill.id === rule.skill);
                    if (row && !seen.has('s:' + rule.skill)) {
                        seen.add('s:' + rule.skill);
                        const sk = row.skill;
                        const lv = sk.changelv ? skillLevel(rule.lv, v, sk) : sk.maxlv;
                        bf.mapped.push({ kind: 'support', id: sk.id, lv, from: name, text: vm.getSkillName(sk.id) + (sk.maxlv > 1 ? ' Lv' + lv : '') });
                        return;
                    }
                }
                // 消耗品：送出端知道道具 → 用它；v1 剛好是道具 id（屬性抵抗藥等）；最後看 EFST_MAP 指定的
                const cid = [b.item, v[0], rule && rule.consumable]
                    .map(x => ITEM_ALIASES[x] || x)
                    .find(x => x && vm.consumablelist.some(c => c.id === x));
                if (cid && !seen.has('c:' + cid)) {
                    seen.add('c:' + cid);
                    const c = vm.consumablelist.find(x => x.id === cid);
                    bf.mapped.push({ kind: 'consumable', id: cid, from: name, text: vm.getConsumableName(c.id, c.name) });
                    return;
                }
                bf.unmapped.push({ efst: b.efst, text: name, v: v.join(', ') });
            });
            out.buffs = bf;
        }
        return out;
    }

    // ---------- 套用 ----------

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // 匯入一律全部帶入，而且先清空：裝備（含自訂/卡片/詞條/武器欄位）與開著的支援技能、消耗品都先清掉。
    // choice 參數保留是為了相容舊呼叫，內容會被忽略
    async function apply(vm, pv, choice) {
        choice = { stats: true, equips: true, buffs: true, clearBuffs: true };
        // 匯入前的變動先記成一步；匯入過程（含 Worker 回來後帶入武器欄位）不記，結束時一次記成一步 → Ctrl+Z 一次還原整次匯入
        vm.flushAutoSave();
        vm.historyApplying = true;
        const summary = [];
        try {
            let classChanged = false;
            const s = vm.status;

            if (choice.stats && pv.stats) {
                const st = pv.stats;
                if (st.job) {
                    classChanged = s.classid !== st.job.classid;
                    s.classid = st.job.classid;
                    s.JobMaxPointType = st.job.tier;
                    s.Transcendent = st.job.trans;
                }
                s.UseJobMaxPoint = true;   // 遊戲裡的角色一定有 Job 加成（分享 / 配置則照當時的設定）
                if (st.blv) s.Level = st.blv;
                if (st.jlv) s.JOBLevel = st.jlv;
                st.rows.forEach(r => { if (r.base) s[r.key] = r.base; });
                st.traits.forEach(r => { s[r.key] = r.base; });
                summary.push(vm.t('ui.charimport.donestats', '素質'));
            }
            // 技能樹配點要在職業換好之後、裝備計算（GetSkillLevel）之前寫入
            if (pv.skills && pv.skills.tree) {
                vm.parseSkillTree(pv.skills.tree);
                summary.push(vm.t('ui.charimport.doneskills', '技能') + ' ' + pv.skills.count);
            }

            // 石碑、寵物：有資料 = 整格換掉（含手動效果，避免跟遊戲道具重複算）；null = 清空；沒有 key / 未對應 = 不動
            const clearPart = part => {
                part.equipname = '';
                vm.$set(part, 'gameItem', null);
                part.effectlist.splice(0);
            };
            for (const c of pv.companions.filter(x => !x.unknown)) {
                const part = vm.equipspartlist[c.pi];
                let item = c.item;
                if (item && c.runes && window.RuneTablet) {
                    const mask = await RuneTablet.maskFromOwned(vm, vm.gameEquipVersion, item.id, c.runes, item.runeOpen)
                        .catch(e => { console.warn('[char-import] 石碑符文對照失敗:', e); return 0; });
                    if (mask) item = GameEquip.normalizeGameItem({ ...item, runeMask: mask });
                }
                clearPart(part);
                if (item) vm.$set(part, 'gameItem', item);
                summary.push(c.part);
            }

            // 只有石碑 / 寵物的資料：其他裝備和 Buff 都不動
            const replaceAll = !!(pv.stats || pv.equips || pv.buffs);
            if (!replaceAll) {
                vm.requestGameEquip();
            } else {
                // 匯入裝備前先整個清空（角色資料沒有裝備時也清空）：所有部位（含卡片/詞條欄、手動輸入的自訂裝備）、彈藥、手動武器欄位，
                // 不保留匯入前的裝備。石碑、寵物除外（上面已處理）
                vm.equipspartlist.forEach((part, pi) => {
                    if (pi === RUNE_PART || pi === PET_PART) return;
                    clearPart(part);
                });
                vm.weapon = JSON.parse(JSON.stringify(vm.weapon_init));
                vm.subweapon = JSON.parse(JSON.stringify(vm.subweapon_init));
                vm.lastGameEquipSig = '';
                vm.lastGameWeaponSig = '';
                const eqRows = pv.equips ? pv.equips.rows : [];
                eqRows.forEach(r => {
                    const part = vm.equipspartlist[r.pi];
                    const grade = GameEquip.itemHasGrade(vm.gameItemNames, r.id) ? r.grade : 0;
                    vm.$set(part, 'gameItem', GameEquip.normalizeGameItem({ id: r.id, refine: r.ref, grade, slots: r.slots }));
                    const rows = r.opts.filter(o => o.eff).map(o => ({
                        EffectNumber: o.eff.value, EffectType: { id: o.eff.id }, Enable: true,
                        targetId: vm.normalizeTargetId(o.eff.targetId), imported: true,
                    }));
                    if (!rows.length) return;
                    const ai = affixPartOf(r.pi);
                    (ai > -1 ? vm.equipspartlist[ai] : part).effectlist.push(...rows);
                });
                vm.gameAmmo = pv.equips && pv.equips.ammo ? { id: pv.equips.ammo.id } : null;
                vm.requestGameEquip();
                vm.ChangeWeapon(); // 武器欄位已重置；沒有遊戲武器時也要重算精煉 ATK 等
                summary.push(vm.t('ui.charimport.doneequips', '裝備') + ' ' + eqRows.length);
            }

            // 先關掉目前開著的支援技能與消耗品（角色資料沒有 Buff 時也關掉）
            if (replaceAll) {
                vm.DefaultDB_SupportSkill.forEach(x => { if (!x.skill.passive) x.skill.active = false; });
                vm.consumablelist.forEach(c => vm.$set(c, 'active', false));
                if (!pv.buffs) vm.OnComputeConsumable();
            }
            if (pv.buffs) {
                pv.buffs.mapped.forEach(b => {
                    if (b.kind === 'support') {
                        const row = vm.DefaultDB_SupportSkill.find(x => x.skill.id === b.id);
                        if (!row) return;
                        const sk = row.skill;
                        const conflicts = (sk.conflict || '').split(',').filter(x => x);
                        vm.DefaultDB_SupportSkill.forEach(x => { if (conflicts.includes(x.skill.id)) x.skill.active = false; });
                        if (sk.changelv) sk.lv = b.lv;
                        sk.active = true;
                        // 不是目前職業的支援技能要勾 select 才會出現在「其他支援技能」清單
                        if (!sk.class.split(',').includes(s.classid)) sk.select = true;
                    } else {
                        const c = vm.consumablelist.find(x => x.id === b.id);
                        if (!c) return;
                        if (EXCLUSIVE_GROUPS.includes(c.group)) vm.consumablelist.forEach(x => { if (x.group === c.group) vm.$set(x, 'active', false); });
                        vm.$set(c, 'active', true);
                    }
                });
                vm.OnComputeConsumable();
                summary.push('Buff ' + pv.buffs.mapped.length);
            }

            if (classChanged) vm.onChangeClass();
            else vm.onOption();

            // 等 Worker 算完裝備（含帶入武器欄位觸發的重算）再記歷史（跟上一步/下一步共用同一個等待）
            await vm.waitGameEquipSettled();
        } finally {
            vm.historyApplying = false;
            // 匯入過程中使用者按的上一步/下一步（排隊中）接著做
            const next = vm._historyQueue && vm._historyQueue.shift();
            if (next) setTimeout(() => vm.stepHistory(next[0], next[1]), 0);
            vm.flushAutoSave();
        }
        if (typeof trackEvent === 'function') trackEvent('char_import', '角色匯入', pv.edition, Object.keys(choice).filter(k => choice[k]).join(','));
        return summary;
    }

    // ---------- 預覽對話框 ----------

    Vue.component('char-import-dialog', {
        props: {
            visible: { type: Boolean, default: false },
            preview: { type: Object, default: null },
            pasteMode: { type: Boolean, default: false },
            busy: { type: Boolean, default: false },
            t: { type: Function, required: true },
        },
        data() {
            return { choice: { stats: true, equips: true, buffs: true, clearBuffs: true }, text: '' };
        },
        watch: {
            preview(p) {
                if (!p) return;
                this.choice = { stats: !!p.stats, equips: !!p.equips, buffs: !!p.buffs, clearBuffs: true };
            },
            visible(v) { if (v && this.pasteMode) this.text = ''; },
        },
        computed: {
            title() {
                if (this.pasteMode && !this.preview) return this.t('ui.charimport.pastetitle', '貼上角色資料');
                const p = this.preview;
                return this.t('ui.charimport.title', '匯入角色資料') + (p && p.name ? '：' + p.name : '');
            },
            timeText() {
                const d = this.preview && this.preview.at;
                if (!d) return '';
                const z = n => String(n).padStart(2, '0');
                return d.getFullYear() + '/' + z(d.getMonth() + 1) + '/' + z(d.getDate()) + ' ' + z(d.getHours()) + ':' + z(d.getMinutes());
            },
            canApply() {
                const p = this.preview;
                return p && !p.mismatch && !!(p.stats || p.equips || p.buffs || p.companions.some(c => !c.unknown));
            },
        },
        methods: {
            close() { this.$emit('update:visible', false); },
            signed(n) { return n > 0 ? '+' + n : (n < 0 ? String(n) : ''); },
            async readClipboard() {
                try { this.text = await navigator.clipboard.readText(); } catch (e) { /* 沒權限就讓使用者自己貼 */ }
            },
        },
        template: `
<el-dialog :visible="visible" @update:visible="v => $emit('update:visible', v)" width="720px" top="6vh" append-to-body
    custom-class="char-import-dialog" :title="title" @close="close" :close-on-click-modal="false">
  <template v-if="pasteMode && !preview">
    <div class="ci-hint">{{ t('ui.charimport.pastehint', '將 ROLINK: 開頭的內容貼在這裡') }}</div>
    <el-input type="textarea" v-model="text" :rows="5" :placeholder="'ROLINK:…'"></el-input>
    <div class="ci-footer">
      <el-button size="small" icon="el-icon-document-copy" @click="readClipboard">{{ t('ui.charimport.fromclipboard', '從剪貼簿貼上') }}</el-button>
      <span style="flex:1"></span>
      <el-button size="small" @click="close">{{ t('ui.common.cancel', '取消') }}</el-button>
      <el-button size="small" type="primary" :disabled="!text.trim()" :loading="busy" @click="$emit('paste', text)">{{ t('ui.charimport.read', '讀取') }}</el-button>
    </div>
  </template>
  <template v-else-if="preview">
   <div class="ci-scroll themed-scrollbar">
    <div class="ci-meta">
      <el-tag size="mini" :type="preview.mismatch ? 'warning' : 'success'">{{ preview.editionLabel }}</el-tag>
      <span v-if="timeText">{{ timeText }}</span>
      <span v-if="preview.src" class="ci-src">{{ preview.src }}</span>
    </div>
    <el-alert v-if="preview.mismatch" type="warning" :closable="false" show-icon class="ci-alert"
        :title="t('ui.charimport.mismatch', '這份資料是 {0}，計算機目前是其他版本，要先切換版本才能匯入。').replace('{0}', preview.editionLabel)"></el-alert>

    <div v-if="preview.stats" class="ci-section">
      <div class="ci-check">{{ t('ui.charimport.secstats', '職業與素質') }}</div>
      <div class="ci-body">
        <div class="ci-job" v-if="preview.stats.jobLabel || preview.stats.blv">
          <b>{{ preview.stats.jobLabel }}</b>
          <span v-if="preview.stats.blv">Base Lv {{ preview.stats.blv }}</span>
          <span v-if="preview.stats.jlv">Job Lv {{ preview.stats.jlv }}</span>
        </div>
        <div class="ci-stats" v-if="preview.stats.rows.length">
          <div v-for="r in preview.stats.rows.concat(preview.stats.traits)" :key="r.key" class="ci-stat">
            <span class="ci-stat-key">{{ r.key }}</span>
            <span class="ci-stat-val">{{ r.base }}</span><span class="ci-stat-bonus" v-if="r.bonus">{{ signed(r.bonus) }}</span>
          </div>
        </div>
        <div class="ci-note">{{ t('ui.charimport.statsnote', '只帶入基本素質（+ 後面是遊戲裡裝備 / Buff 的加成，僅供核對，計算機會自己算）') }}</div>
      </div>
    </div>

    <div v-if="preview.skills" class="ci-section">
      <div class="ci-check">{{ t('ui.charimport.secskills', '技能樹配點') }}（{{ preview.skills.count }}）</div>
      <div class="ci-body">
        <div class="ci-buffs">
          <span v-for="p in preview.skills.pages" :key="p.key" class="ci-buff">{{ p.label }}：{{ t('ui.charimport.skillsum', '{n} 個技能，共 {l} 級').replace('{n}', p.skills).replace('{l}', p.levels) }}</span>
        </div>
        <div v-if="preview.skills.unmapped.length" class="ci-buffs ci-unmapped">
          <span class="ci-un-label">{{ t('ui.charimport.unmapped', '未對應') }}：</span>
          <span v-for="u in preview.skills.unmapped" :key="'k' + u.id" class="ci-buff" :title="'#' + u.id">{{ u.text }}</span>
        </div>
        <div class="ci-note" v-if="preview.skills.tree">{{ t('ui.charimport.skillsnote', '會取代這個職業目前的技能樹配點') }}</div>
      </div>
    </div>

    <div v-if="preview.equips || preview.companions.length" class="ci-section">
      <div class="ci-check">{{ t('ui.charimport.secequips', '裝備') }}<template v-if="preview.equips">（{{ preview.equips.rows.length }}）</template></div>
      <div class="ci-body">
       <template v-if="preview.equips">
        <div v-for="r in preview.equips.rows" :key="r.pi" class="ci-eq">
          <span class="ci-part">{{ r.part }}</span>
          <div class="ci-eq-main">
            <div class="ci-eq-name">{{ r.title }}</div>
            <div v-if="r.slotNames.length" class="ci-eq-slots"><span v-for="(n, i) in r.slotNames" :key="i">[{{ n }}]</span></div>
            <div v-if="r.opts.length" class="ci-eq-opts">
              <span v-for="(o, i) in r.opts" :key="i" :class="o.eff ? 'ci-opt' : 'ci-opt ci-opt-un'"
                  :title="o.eff ? '' : t('ui.charimport.optunmapped', '計算機沒有對應的效果，不會帶入')">{{ o.text }}</span>
            </div>
          </div>
        </div>
        <div v-if="preview.equips.ammo" class="ci-eq">
          <span class="ci-part">{{ t('ui.charimport.ammo', '箭矢 / 彈藥') }}</span>
          <div class="ci-eq-main"><div class="ci-eq-name">{{ preview.equips.ammo.title }}</div></div>
        </div>
        <div v-for="u in preview.equips.unknown" :key="'u' + u.id + u.wear" class="ci-eq ci-unmapped">
          <span class="ci-part">{{ t('ui.charimport.unmapped', '未對應') }}</span>
          <div class="ci-eq-main">{{ u.title }} <span class="ci-src">wear={{ u.wear }}</span></div>
        </div>
       </template>
        <div v-for="c in preview.companions" :key="'c' + c.pi" class="ci-eq" :class="{ 'ci-unmapped': c.unknown }">
          <span class="ci-part">{{ c.unknown ? t('ui.charimport.unmapped', '未對應') : c.part }}</span>
          <div class="ci-eq-main" v-if="c.unknown">{{ c.part }} {{ c.title }} <span class="ci-src" v-if="c.title !== '#' + c.id">#{{ c.id }}</span></div>
          <div class="ci-eq-main" v-else>
            <div class="ci-eq-name">{{ c.title }}</div>
            <div v-if="c.detail" class="ci-eq-slots"><span>{{ c.detail }}</span></div>
          </div>
        </div>
        <div class="ci-note" v-if="preview.equips">{{ t('ui.charimport.equipsnote2', '會先清空目前所有裝備再帶入（石碑、寵物沒有資料時不動）；詞條放進各部位的「詞條」欄') }}</div>
      </div>
    </div>

    <div v-if="preview.buffs" class="ci-section">
      <div class="ci-check">Buff（{{ preview.buffs.mapped.length }}）</div>
      <div class="ci-body">
        <div class="ci-buffs">
          <span v-for="b in preview.buffs.mapped" :key="b.kind + b.id" class="ci-buff" :title="b.from">{{ b.text }}</span>
          <span v-if="!preview.buffs.mapped.length" class="ci-note">{{ t('ui.charimport.nobuff', '沒有計算機認得的 Buff') }}</span>
        </div>
        <div v-if="preview.buffs.unmapped.length" class="ci-buffs ci-unmapped">
          <span class="ci-un-label">{{ t('ui.charimport.unmapped', '未對應') }}：</span>
          <span v-for="b in preview.buffs.unmapped" :key="'e' + b.efst" class="ci-buff" :title="'EFST ' + b.efst + ' (' + b.v + ')'">{{ b.text }}</span>
        </div>
        <div class="ci-note">{{ t('ui.charimport.clearbuffsnote', '會先關掉目前開著的支援技能與消耗品再帶入') }}</div>
      </div>
    </div>
   </div>

    <div class="ci-footer">
      <span class="ci-note">{{ t('ui.charimport.undohint', '匯入後可以按 Ctrl+Z 一次還原') }}</span>
      <span style="flex:1"></span>
      <el-button size="small" @click="close">{{ t('ui.common.cancel', '取消') }}</el-button>
      <el-button v-if="preview.mismatch" size="small" type="warning" @click="$emit('switch')">
        {{ t('ui.charimport.switch', '切換到 {0} 並匯入').replace('{0}', preview.editionLabel) }}</el-button>
      <el-button v-else size="small" type="primary" :disabled="!canApply" :loading="busy" @click="$emit('apply', Object.assign({}, choice))">
        {{ t('ui.charimport.apply', '匯入') }}</el-button>
    </div>
  </template>
</el-dialog>`,
    });

    window.CharImport = {
        PENDING_KEY, SNAPSHOT_VERSION, WEAR_ORDER, EFST_MAP,
        decode, takePending, hasPending, switchEdition, analyze, apply,
        partOfWear, affixPartOf, optionEffect, optionText, jobOf,
    };
})();
