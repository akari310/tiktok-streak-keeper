<div align="center">
  <img src="docs/logo.png" alt="TikTok Streak Keeper logo" width="92" height="92" />

  <h1>TikTok Streak Keeper</h1>

  <p><strong>Bot giữ chuỗi TikTok gọn nhẹ dùng Playwright (Node.js)</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Node.js-Playwright-2ea043?style=flat-square&logo=node.js&logoColor=white" alt="Node.js & Playwright" />
    <img src="https://img.shields.io/badge/Automation-GitHub%20Actions-2088FF?style=flat-square&logo=github-actions&logoColor=white" alt="GitHub Actions" />
    <img src="https://img.shields.io/badge/Alerts-Discord%20%2F%20Telegram-ff2d55?style=flat-square" alt="Alerts" />
  </p>
</div>

---

Bot giữ chuỗi TikTok gọn nhẹ dùng **Playwright (Node.js)**, hỗ trợ:
- **Duyệt hộp thư 1 lần (`O(n)`)**: không tải lại inbox hay click lặp lại từng người như các script Selenium cũ.
- **Chạy tự động trên GitHub Actions** (2 lần/ngày lúc 08:00 và 20:00 giờ VN để lần 2 bù nếu lần 1 lỗi) **hoặc chạy local trên Windows** (Task Scheduler).
- **Chống gửi trùng theo ngày (`docs/status.json`)** và tự động chụp ảnh lỗi (`artifacts/`) khi hết cookie hoặc dính CAPTCHA.
- **Cảnh báo tức thì qua Discord / Telegram** nếu cookie hết hạn, bị chặn CAPTCHA, hoặc sót bạn bè.
- **Dashboard tĩnh trên GitHub Pages (`docs/index.html`)** để theo dõi trạng thái giữ chuỗi mỗi ngày.

> **Lưu ý về GitHub Pages:** GitHub Pages chỉ host web tĩnh nên chỉ dùng làm trang **Dashboard trạng thái** (`docs/index.html`), còn phần chạy trình duyệt gửi tin nhắn chạy qua **GitHub Actions** hoặc **máy cá nhân**.

---

## Cách 1: Chạy hoàn toàn trên GitHub (Actions + GitHub Pages)

1. **Push repo này lên GitHub** (nhớ kiểm tra file `friends.txt` hoặc dùng biến `FRIENDS_LIST`).
   - Nếu bạn dùng tài khoản GitHub Free, GitHub Pages yêu cầu repo **Public**. Khi để Public, hãy bật biến `MASK_USERNAMES=true` để che tên bạn bè trong `docs/status.json`, và **tuyệt đối không commit** `cookies.json` hay `.env`.
2. **Bật GitHub Pages**:
   - Vào **Settings → Pages → Build and deployment**.
   - Chọn **Deploy from a branch**, nhánh `main`, thư mục `/docs` → **Save**.
3. **Lấy Cookie TikTok & thêm Secrets**:
   - Cách dễ nhất: chạy local `npm install` rồi `npm run login`, đăng nhập 1 lần để lấy file `cookies.json`. (Hoặc export JSON cookie của `tiktok.com` bằng extension Cookie-Editor.)
   - Vào **Settings → Secrets and variables → Actions → Secrets**, thêm:
     - `TIKTOK_COOKIES_JSON`: toàn bộ nội dung file `cookies.json` (hoặc dùng `TIKTOK_SESSION_ID` chỉ chứa giá trị cookie `sessionid`).
     - `FRIENDS_LIST` *(tùy chọn)*: danh sách username cách nhau bằng dấu phẩy, ví dụ `ban1,ban2` (nếu không muốn liệt kê trong `friends.txt`).
     - `DISCORD_WEBHOOK_URL` hoặc `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` *(khuyên dùng để nhận báo lỗi ngay nếu cookie hết hạn)*.
4. **Test thử**:
   - Vào tab **Actions → TikTok Streak Keeper → Run workflow**, bật `dry_run = true` để kiểm tra trước, sau đó chạy thật.

---

## Cách 2: Chạy trên máy Windows (ổn định nhất, ít bị CAPTCHA)

IP dân cư trên máy cá nhân giữ session sống lâu hơn nhiều so với IP GitHub Actions.

```powershell
npm install
npx playwright install chromium

# 1. Đăng nhập 1 lần để lưu cookies.json
npm run login

# 2. Liệt kê danh sách hộp thư để chọn thủ công những người muốn giữ chuỗi vào friends.txt
npm run pick

# 3. Chạy thử không gửi thật
npm run dry-run

# 4. Chạy thật
npm start
```

### Hẹn giờ tự động mỗi ngày trên Windows
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-task.ps1 -Time "08:00"
```

*(Mẹo: nếu máy đã có Google Chrome và muốn dùng profile bền vững không cần cài Chromium riêng, thêm vào `.env`: `CHROME_CHANNEL=chrome` và `PERSISTENT_PROFILE_DIR=user_data`.)*
