# 自動配裝維護紀錄

## 2026-12-15　批次中斷與結果保留

以 gh-pages 的 0599b03 為修改基準。此筆記錄建立時只改本機前端，未發布，未變更方案、Worker 或傷害公式。

### 問題與判斷

台服 Zero 自動配裝偶發 Failed to fetch。既有監控出現 exceededResources，正式端點少量模擬試算皆成功。監控涵蓋整個 Worker，無法把單一瀏覽器失敗歸因到 CPU、記憶體或指定路徑。瀏覽器未取得回應時也可能有網路或跨來源問題。原先重送相同資料最多三次，等待合計 12 秒。搜尋只在整個階段成功後才將結果寫入快取。

### 修改順序與設計

1. 追蹤 index.html → js/auto_equip.js 的 search / evalStates → js/equip_trial.js 的 Trial.evaluate。試穿、貢獻度也使用 Trial，沿用原本回傳順序與結束時的角色還原流程。
2. postJSON 對每次請求設 15 秒逾時，包含讀取回應。未收到完整回應、408、413、5xx 可縮批。429 每次等 10 秒，最多 6 次，等待中可停止。一般 4xx 直接回報。回傳筆數不符時停止計分。
3. requestBatch 以裝備 200 組、公式 300 筆起跑。超過 25 筆的失敗批次約減半，公式邊界按完整角色組對齊。25 筆以下最多額外重試兩次。各端點的上限只在本次 Trial 內生效。雙手裝備重算時保留原詞條索引。
4. 每批公式完成即透過 onBatch(batch, offset) 寫入本次搜尋快取。永久失敗時標示中斷，仍由原排序和排除規則篩選已完成的組合。重整頁面或重新搜尋會清空快取，不提供跨頁續算。
5. index.html 版本更新為 equip_trial.js v3、auto_equip.js v40。請一起發布，避免混用新舊回呼介面。

### 驗證與接手步驟

從專案根目錄執行

```powershell
node --check js/equip_trial.js
node --check js/auto_equip.js
node --test tools/equip_trial.test.mjs
git diff --check
```

本機 Node 20 通過 7 項離線測試，涵蓋拆批、連鎖電擊五筆對齊、限流、逾時、停止、部分排名與正常搜尋。測試以模擬回應取代網路與公式。另在有私有後端的環境執行 `node --test worker/test/equip-batch.test.mjs`，台服 Zero 和 RO 各 120 組批次與逐組比對通過。

尚待瀏覽器驗證。localhost 會連到本機 8787，依 worker/README.md 啟動。選台服 Zero、鎖定一件核心裝備，用同一角色比對物理和魔法搜尋、停止、斷線後的部分排名、試穿及原裝備還原。正式發布後確認載入兩支新版腳本。

在開發者工具篩選 [equip-trial]。request 記錄端點、筆數、耗時 ms、HTTP 狀態及逾時，split 記錄縮批前後的上限。狀態 null 表示瀏覽器沒有取得 HTTP 狀態。不要將角色內容、請求本文或憑證貼進公開紀錄。比對同一時段的 Cloudflare 錯誤分類、搜尋完成率、整次耗時與 429 次數。縮批可能增加總請求數，未量測前不要推斷速度改善。

回退時請針對本次修改一併還原兩支腳本與 index.html 引用，保留後續其他修改，發布時使用新的快取版本。後端不需要同步回退。

### 發布準備

2026-12-15　公開日誌採用「最佳化自動配裝」。本次僅發布前端，部署狀態以 GitHub Pages 和實際載入的版本為準。
