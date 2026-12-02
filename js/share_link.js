/*
 * 分享連結：把目前整套配置（跟「儲存配置」同一份 buildAllSetSnapshot() 格式）壓成網址，給別人打開就載入。
 *
 * 網址：<計算機網址>[?zero]#share=<編碼>
 *   v2（現在）：JSON {v, ed, c}，c = 精簡資料（js/share_compact.js）；v1（舊連結，仍可讀）：{v, ed, s}，s = 整份快照
 *   編碼 = JSON → deflate-raw → base64url（跟 js/char_import.js 的 #rolink= 同一套壓縮）
 *   ed = twro / twroz / roz-global：開的人版本不同時，先切到分享者的版本再載入
 *
 * 流程：<head> 的小段程式把 #share= 搬進 sessionStorage（不進 GA / 瀏覽紀錄）→ 啟動完成、自動暫存還原後
 * takePending() → decode() → 確認對話框 → 載入（記成一步，Ctrl+Z 可回到自己原本的配置）。
 */
(function () {
    const PENDING_KEY = 'ROCalc_PendingShare';          // 跟 index.html <head> 的那段程式同一個 key
    const SWITCHED_KEY = 'ROCalc_PendingShareSwitched'; // 已經為了這份分享切過版本，避免切不過去時無限重開
    const HASH_KEY = '#share=';
    const VERSION = 2;

    function bytesToB64url(bytes) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function b64urlToBytes(s) {
        s = s.replace(/-/g, '+').replace(/_/g, '/');
        s += '='.repeat((4 - (s.length % 4)) % 4);
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    // 防「解壓縮炸彈」：分享連結 / 配裝圖可能是別人做的，壓縮後很小、解開卻是幾 GB 會把分頁撐爆。
    // 一般配置編碼約 2~3KB、解開幾十 KB，上限抓很寬
    const MAX_CODE_LEN = 200000;          // 編碼字元數
    const MAX_DECODED = 5 * 1024 * 1024;  // 解壓後 bytes

    async function pipe(bytes, stream, limit) {
        const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
        const parts = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (limit && total > limit) {
                try { await reader.cancel(); } catch (e) {}
                throw new Error('format');
            }
            parts.push(value);
        }
        const out = new Uint8Array(total);
        let off = 0;
        for (const p of parts) { out.set(p, off); off += p.length; }
        return out;
    }

    function editionOf(vm) {
        if (!vm.isZeroMode) return 'twro';
        return vm.settings.zeroRegion === 'global' ? 'roz-global' : 'twroz';
    }

    // 配置 → 分享網址。source 不給 = 目前頁面；給 = 配置清單裡的某一筆（同格式，多了 Damage 等顯示用欄位）
    async function build(vm, source) {
        const snap = JSON.parse(JSON.stringify(source || vm.buildAllSetSnapshot()));
        // Option 全部是推導值，載入時不會用（onLoadAllSetSave 也沒讀），拿掉省很多長度；傷害文字是存檔當下的顯示用
        ['Option', 'Damage', 'DamageDPS', 'NormalAttackDPS'].forEach(k => delete snap[k]);
        const json = JSON.stringify({ v: VERSION, ed: editionOf(vm), c: ShareCompact.pack(vm, snap) });
        const code = bytesToB64url(await pipe(new TextEncoder().encode(json), new CompressionStream('deflate-raw')));
        const url = new URL(location.href);
        url.hash = '';
        url.search = '';
        if (vm.isZeroMode) url.searchParams.set('zero', '');
        return url.toString().replace(/zero=(?=&|$)/, 'zero') + HASH_KEY + code;
    }

    // 整段網址 / #share=… / 純編碼都接受
    async function decode(text) {
        text = String(text || '').trim();
        const h = text.indexOf(HASH_KEY);
        if (h >= 0) text = text.slice(h + HASH_KEY.length);
        if (text.length > MAX_CODE_LEN || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('format');
        const data = JSON.parse(new TextDecoder().decode(await pipe(b64urlToBytes(text), new DecompressionStream('deflate-raw'), MAX_DECODED)));
        if (!data || typeof data !== 'object' || typeof data.v !== 'number') throw new Error('format');
        if (data.v > VERSION) throw new Error('newer');
        if (data.v >= 2) {
            if (!data.c || typeof data.c !== 'object' || !Array.isArray(data.c.t)) throw new Error('format');
        } else if (!data.s || typeof data.s !== 'object' || !data.s.Status || typeof data.s.Status !== 'object') throw new Error('format');
        if (data.ed != null && ['twro', 'twroz', 'roz-global'].indexOf(data.ed) < 0) throw new Error('format');
        return data;
    }

    // 解出來的資料 → 快照。v2 要查目前版本的技能 / 敵人 / 道具，所以要在切好版本之後才呼叫
    function expand(vm, data) {
        if (data.v < 2) return data.s;
        return ShareCompact.unpack(vm, data.c);
    }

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

    // 版本不同：資料放回 sessionStorage，切到分享者的版本重開，重開後再載入。回傳 false = 已經切過一次了（不再切）
    function switchEdition(vm, edition, text) {
        let switched = false;
        try { switched = sessionStorage.getItem(SWITCHED_KEY) === '1'; } catch (e) {}
        if (switched) return false;
        try {
            sessionStorage.setItem(PENDING_KEY, text);
            sessionStorage.setItem(SWITCHED_KEY, '1');
        } catch (e) { return false; }
        const url = new URL(location.href);
        url.hash = '';
        if (edition === 'twro') {
            url.searchParams.delete('zero');
        } else {
            url.searchParams.set('zero', '');
            const region = edition === 'roz-global' ? 'global' : 'tw';
            if (vm.settings.zeroRegion !== region) {
                vm.settings.zeroRegion = region;
                vm.saveSettings();
            }
        }
        const next = url.toString().replace(/zero=(?=&|$)/, 'zero');
        if (next === location.href.split('#')[0]) location.reload();
        else location.href = next;
        return true;
    }

    function clearSwitched() {
        try { sessionStorage.removeItem(SWITCHED_KEY); } catch (e) {}
    }

    // 載入：跟上一步/下一步一樣，等 Worker 算完裝備才記歷史 → Ctrl+Z 一次回到載入前
    async function apply(vm, snap) {
        vm.flushAutoSave();
        vm.historyApplying = true;
        try {
            vm.onLoadAllSetSave(JSON.parse(JSON.stringify(snap)), true);
            await vm.waitGameEquipSettled();
        } finally {
            vm.historyApplying = false;
            const next = vm._historyQueue && vm._historyQueue.shift();
            if (next) setTimeout(() => vm.stepHistory(next[0], next[1]), 0);
            vm.flushAutoSave();
        }
    }

    window.ShareLink = { build, decode, expand, takePending, hasPending, switchEdition, clearSwitched, apply, editionOf };
})();
