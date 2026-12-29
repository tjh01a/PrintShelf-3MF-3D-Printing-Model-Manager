# PrintShelf 创意工坊官网 & 免费云端广场部署指南（方案 A）

本指南面向开发者，全程 **0 元免费、无需绑信用卡、无需备案**，约 5 分钟即可上线。

---

## 第一步：创建免费 Supabase 后端（2 分钟）

1. 打开 [https://supabase.com](https://supabase.com)，使用 GitHub 账号登录，点击 **New project**。
2. 填写项目名（如 `printshelf-workshop`），Region 选 **Singapore (Southeast Asia)** 或 **Tokyo**（国内访问较快），点击创建等待约 1 分钟。
3. 左侧进入 **SQL Editor → New query**，打开仓库里的 [`docs/workshop-supabase-schema.sql`](./workshop-supabase-schema.sql)，全选粘贴进去。
4. **★ 必改安全步骤**：在脚本中找到：
   ```sql
   'CHANGE_ME_TO_YOUR_PRIVATE_ADMIN_PASSWORD'
   ```
   把它替换成**只有你一个人知道的管理员口令**（例如 `MySuperSecret2026!`），然后点击右下角 **Run** 执行。
   > ⚠️ 管理员口令仅以 bcrypt 不可逆哈希存放在 Supabase 私有表里，**绝对不要写入任何前端/客户端代码或提交到 GitHub**。
5. 左侧进入 **Project Settings → API**，复制两项公开连接信息：
   - **Project URL**（形如 `https://xxxxxxxx.supabase.co`）
   - **anon public** key（形如 `eyJhbGciOi...`）

---

## 第二步：把连接地址写入客户端与官网配置（1 分钟）

只需改两个文件（这两项都是公开的客户端只读/限流连接信息，安全靠 SQL 里的 RLS + RPC + 双桶白名单保障）：

1. **PrintShelf 客户端默认连接**：打开 `src/core/workshop-cloud-defaults.js`，填入：
   ```js
   CLOUD_URL: 'https://xxxxxxxx.supabase.co',
   CLOUD_ANON_KEY: 'eyJhbGciOi...',
   ```
2. **创意工坊官网连接**：打开 `website/config.js`，填入同样的 `cloudUrl` 与 `cloudAnonKey`。

---

## 第三步：免费部署官网到 Cloudflare Pages（2 分钟）

1. 打开 [https://dash.cloudflare.com](https://dash.cloudflare.com) 免费注册/登录（无需绑卡）。
2. 左侧进入 **Workers & Pages → Create → Pages → Connect to Git**，选择你的 GitHub 仓库 `PrintShelf-3MF-3D-Printing-Model-Manager`。
3. 填写构建配置：
   - **Project name**：`printshelf`（部署完成后自动获得免费域名 **`https://printshelf.pages.dev`**；若被占用可改 `printshelf-hub` / `printcard`）
   - **Build command**：留空（纯静态零构建）
   - **Build output directory**：`website`
4. 点击 **Save and Deploy**，约 30 秒即可通过 `https://printshelf.pages.dev` 打开官网！
5. （可选）将来购买独立短域名（如 `printshelf.cc` / `printshelf.top`）后，在 Pages 项目 → **Custom domains** 里一键绑定即可，国内访问更稳。

---

## 第四步：开启自动保活（防止免费版 7 天休眠）

1. 打开你的 GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**。
2. 添加 2 条 Secret：
   - `SUPABASE_URL`：你的 Supabase Project URL
   - `SUPABASE_ANON_KEY`：你的 Supabase anon public key
3. 仓库已内置 `.github/workflows/supabase-keepalive.yml`，每 3 天自动发一次心跳请求，永久保持唤醒。

---

## 日常管理员操作（删卡 / 下架）

- **在官网删卡**：点左下角锁图标「管理员」→ 输入你的私人口令 → 卡片详情和右上角即出现「下架」与「彻底删除」按钮。
- **在 PrintShelf 客户端删卡**：创意工坊 → 云端广场 → 右上角点「🛡 管理」输入口令 → 直接一键下架或删除违规卡片。
- **在 Supabase 后台删卡**：打开 Supabase → Table Editor → `workshop_cards` 直接删除对应行。
