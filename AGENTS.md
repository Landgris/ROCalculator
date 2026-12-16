# ROCalculator 維護入口

- 自動配裝、裝備試穿或批次連線問題請先讀 [維護紀錄](docs/AUTO_EQUIP_MAINTENANCE.md)。後續修正請追加日期、症狀、證據、變更、測試與上線狀態，區分推測與已驗證的結論。
- 本專案前端位於公開的 gh-pages 分支。依 .gitignore 保持 worker/ 私有，不要強制加入原始公式、監控資料、憑證或本機設定。若有本機 worker/monitor/auto-equip-history.md，可查閱該機的診斷摘要。
- 前端配裝測試從根目錄執行 `node --test tools/equip_trial.test.mjs`。修改瀏覽器腳本請核對 index.html 的版本參數。
- GitHub Pages 前端和 Cloudflare Worker 分開發布。交接時註明是否已發布及實際驗證環境。
- 公開更新日誌 `data/update_logs.json` 每項只寫一句簡短繁體中文，例如「最佳化自動配裝」。技術原因與測試細節留在維護紀錄。
- RO 正式服資料匯入請看維護紀錄中的「RO 版資料更新」。equipmentproperties.lub 屬於本機 worker/data-src/standard/，iteminfo_new.lub 留在 data/grf/standard/。更新公式或裝備後記得驗證 Worker 版本會讓配裝快取失效。

## 本機測試
- 使用者要求每次需要測試時，先確認 Live Server 與本機 Worker 是否運作。未啟動時啟動兩者，實際檢查頁面與 API，並回覆可點擊的 Live Server 網頁連結（RO 與 Zero）。只監聽本機，不公開 worker/ 或憑證。
- 在專案根目錄執行 `./worker/tools/start-local.ps1` 可啟動缺少的本機服務。提供 [RO](http://127.0.0.1:5500/index.html) 和 [Zero](http://127.0.0.1:5500/index.html?zero) 連結。發布另依使用者當次指示。
