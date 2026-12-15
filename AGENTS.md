# ROCalculator 維護入口

- 自動配裝、裝備試穿或批次連線問題請先讀 [維護紀錄](docs/AUTO_EQUIP_MAINTENANCE.md)。後續修正請追加日期、症狀、證據、變更、測試與上線狀態，區分推測與已驗證的結論。
- 本專案前端位於公開的 gh-pages 分支。依 .gitignore 保持 worker/ 私有，不要強制加入原始公式、監控資料、憑證或本機設定。若有本機 worker/monitor/auto-equip-history.md，可查閱該機的診斷摘要。
- 前端配裝測試從根目錄執行 `node --test tools/equip_trial.test.mjs`。修改瀏覽器腳本請核對 index.html 的版本參數。
- GitHub Pages 前端和 Cloudflare Worker 分開發布。交接時註明是否已發布及實際驗證環境。
- 公開更新日誌 `data/update_logs.json` 每項只寫一句簡短繁體中文，例如「最佳化自動配裝」。技術原因與測試細節留在維護紀錄。
