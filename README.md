<div align="center">
  <img src="docs/logo.png" alt="TikTok Streak Keeper logo" width="92" height="92" />

  <h1>TikTok Streak Keeper</h1>

  <p><strong>Lightweight TikTok streak automation powered by Playwright (Node.js)</strong></p>

  <p>
    <a href="#tieng-viet">🇻🇳 Tiếng Việt</a> &nbsp;•&nbsp; <a href="#english">🇬🇧 English</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Node.js-Playwright-2ea043?style=flat-square&logo=node.js&logoColor=white" alt="Node.js & Playwright" />
    <img src="https://img.shields.io/badge/Automation-GitHub%20Actions-2088FF?style=flat-square&logo=github-actions&logoColor=white" alt="GitHub Actions" />
    <img src="https://img.shields.io/badge/Alerts-Telegram%20%2F%20Discord-ff2d55?style=flat-square" alt="Alerts" />
  </p>
</div>

---

<a id="tieng-viet"></a>

## 🇻🇳 Tiếng Việt

Bot giữ chuỗi TikTok gọn nhẹ dùng **Playwright (Node.js)**, hỗ trợ cả nhắn tin 1-1 lẫn nhóm chat:
- **Duyệt hộp thư an toàn khi đổi thứ tự**: sau mỗi lần gửi (cuộc trò chuyện nhảy lên đầu), bot tự đọc lại danh sách từ trên xuống để không bỏ sót người phía sau.
- **Chạy tự động trên GitHub Actions** (mặc định **03:00 sáng** giờ VN, `cron: "0 20 * * *"`) hoặc chạy cục bộ trên Windows (`scripts/install-task.ps1`).
- **Chống gửi trùng theo ngày (`docs/status.json`)**: hỗ trợ test riêng 1 mục tiêu (`TARGET_USER` / `--user`) mà không làm mất thống kê cả ngày.
- **Cảnh báo tức thì qua Telegram / Discord**: gửi tóm tắt kết quả mỗi lần chạy và tự động đính kèm ảnh chụp màn hình lỗi (`sendPhoto`) nếu cookie hết hạn hoặc dính CAPTCHA.
- **Dashboard tĩnh trên GitHub Pages (`docs/index.html`)**: có nút chuyển đổi **VI / EN**, hỗ trợ che tên bạn bè (`MASK_USERNAMES=true`) cho repo Public.

> **Lưu ý về GitHub Pages:** GitHub Pages chỉ host web tĩnh nên chỉ dùng làm trang **Dashboard trạng thái** (`docs/index.html`), còn phần mở trình duyệt gửi tin chạy qua **GitHub Actions** hoặc máy cá nhân.

### Cách 1: Chạy hoàn toàn trên GitHub (Actions + GitHub Pages)

1. **Bật GitHub Pages**:
   - Vào **Settings → Pages → Build and deployment**.
   - Chọn **Deploy from a branch**, nhánh `main`, thư mục `/docs` → **Save**.
2. **Bật quyền Actions**:
   - Vào **Settings → Actions → General → Workflow permissions** → chọn **Read and write permissions**.
3. **Lấy Cookie TikTok & thêm Secrets**:
   - Chạy local 1 lần `npm install` và `node src/index.js --login --channel chrome` để lấy `cookies.json` (chỉ chạy `--login`, sau đó để GitHub Actions chạy để tránh trùng IP).
   - Vào **Settings → Secrets and variables → Actions → Secrets**, thêm:
     - `TIKTOK_COOKIES_JSON`: toàn bộ nội dung file `cookies.json` (hoặc `TIKTOK_SESSION_ID`).
     - `FRIENDS_LIST` *(khuyên dùng nếu repo Public)*: danh sách username / tên nhóm cách nhau bởi dấu phẩy (`ban1,ban2,ten_nhom`).
     - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` *(hoặc `DISCORD_WEBHOOK_URL`)* để nhận báo cáo và ảnh lỗi.
4. **Test thử**:
   - Vào tab **Actions → TikTok Streak Keeper → Run workflow**, có thể nhập `user` để test riêng 1 người hoặc bật `dry_run = true` kiểm tra trước.

### Cách 2: Chạy trên máy Windows

```powershell
npm install
npx playwright install chromium   # Bỏ qua nếu thêm --channel chrome

# 1. Đăng nhập 1 lần lưu cookies.json
npm run login

# 2. Liệt kê hộp thư để chọn thủ công bạn bè/nhóm vào friends.txt
npm run pick

# 3. Chạy thử không gửi thật
npm run dry-run

# 4. Chạy thật hoặc hẹn giờ hằng ngày
npm start
powershell -ExecutionPolicy Bypass -File .\scripts\install-task.ps1 -Time "03:00"
```

---

<a id="english"></a>

## 🇬🇧 English

Lightweight TikTok streak automation powered by **Playwright (Node.js)**, supporting both 1-on-1 DMs and group chats:
- **Reorder-safe inbox traversal**: re-reads the conversation list from the top after each send (when TikTok moves the active thread to index 0) so no target is skipped.
- **Automated via GitHub Actions**: scheduled daily at **03:00 ICT / 20:00 UTC** (`cron: "0 20 * * *"`), or locally via Windows Task Scheduler (`scripts/install-task.ps1`).
- **Daily deduplication (`docs/status.json`)**: skips targets already marked `sent` today and preserves full-day counts during single-target tests (`TARGET_USER` / `--user`).
- **Telegram & Discord alerts**: sends run summaries and automatically attaches failure screenshots (`sendPhoto` on Telegram) when a session expires or hits a CAPTCHA.
- **GitHub Pages Dashboard (`docs/index.html`)**: static dark-mode status page with a **VI / EN** toggle and optional username masking (`MASK_USERNAMES=true`) safe for public repositories.

> **Note on GitHub Pages:** GitHub Pages only serves static assets, so it hosts the status dashboard (`docs/index.html`) while browser automation runs on **GitHub Actions** or locally.

### Option 1: Serverless on GitHub (Actions + GitHub Pages)

1. **Enable GitHub Pages**:
   - Go to **Settings → Pages → Build and deployment**.
   - Select **Deploy from a branch**, branch `main`, folder `/docs` → **Save**.
2. **Enable Workflow Write Access**:
   - Go to **Settings → Actions → General → Workflow permissions** → choose **Read and write permissions**.
3. **Export TikTok Cookies & Configure Secrets**:
   - Run `npm install` and `node src/index.js --login --channel chrome` locally once to generate `cookies.json` (avoid reusing that same cookie locally afterward so TikTok does not invalidate the session across IPs).
   - Under **Settings → Secrets and variables → Actions → Secrets**, add:
     - `TIKTOK_COOKIES_JSON`: full contents of `cookies.json` (or `TIKTOK_SESSION_ID`).
     - `FRIENDS_LIST` *(recommended for public repos)*: comma-separated usernames / group names (`friend1,friend2,group_name`).
     - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` *(or `DISCORD_WEBHOOK_URL`)* for summaries and failure screenshots.
4. **Test**:
   - Open **Actions → TikTok Streak Keeper → Run workflow**, optionally set `dry_run = true` or `user` for a single-target test.

### Option 2: Local Windows Runner

```powershell
npm install
npx playwright install chromium   # Optional if using --channel chrome

# 1. Sign in once to save cookies.json
npm run login

# 2. Interactively pick DM friends / group chats into friends.txt
npm run pick

# 3. Dry run (no messages sent)
npm run dry-run

# 4. Run live or register a daily scheduled task
npm start
powershell -ExecutionPolicy Bypass -File .\scripts\install-task.ps1 -Time "03:00"
```
