# 醫療紀錄：家人版

這是給家人用的唯讀 app，可以裝在手機上，沒有網路也能看。

## 第一次設定（約 5 分鐘）

1. 在 GitHub 建一個新的 repo，例如 `records`。
2. 把這個資料夾裡的檔案全部上傳到 repo 的最上層：`index.html`、`sw.js`、`manifest.webmanifest`、`icon-192.png`、`icon-512.png`。
3. 到 repo 的 **Settings → Pages**，Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾選 `/ (root)`，按 Save。
4. 等 1～2 分鐘，網址會是 `https://你的帳號.github.io/records/`。
5. 在管理 app 的「家人版」分頁設定密碼，按「匯出 data.json」，再把 `data.json` 上傳到同一個 repo。

## 每次更新資料

在管理 app 按「匯出 data.json」，再到 GitHub repo 按 **Add file → Upload files**，上傳新的 `data.json`，覆蓋舊檔，最後按 Commit。家人在 app 裡按「更新」就會拿到新資料。

## 家人怎麼安裝

- **iPhone**：用 Safari 打開網址 → 分享按鈕 → 「加入主畫面」
- **Android**：用 Chrome 打開網址 → 選單 → 「安裝應用程式」或「加到主畫面」

第一次打開需要網路。每次打開都要輸入密碼；離開 app 超過 5 分鐘會自動上鎖。

## 問問題

家人版的「問問題」分頁可以問檢查紀錄相關的問題（需要網路），全家一天最多 20 題，每題都會記錄。設定方法見 `問答伺服器設定.md`，伺服器程式在 `worker.js`。

## 安全

- GitHub Pages 的網站是公開的，所以 `data.json` 裡的資料都加密過；沒有密碼的人看不懂。
- 密碼請用長一點、不好猜的句子，不要用生日或電話號碼。
- 報告清晰版和錄音放在 Google 雲端硬碟，設成「知道連結的人可檢視」。連結只寫在加密資料裡，不會出現在公開網站上。
- 如果要換密碼，用新密碼匯出一次就好。家人下次按「更新」時，app 會請他們輸入新密碼。
