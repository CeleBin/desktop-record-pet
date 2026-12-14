# 桌宠笔记网页版

## 部署云端版

1. 在 Supabase 项目的 SQL Editor 中执行本目录的 schema.sql。可以重复执行。它为每位登录用户隔离笔记、文件夹和标签。
2. 在 Authentication 的 Users 中创建个人邮箱密码账号并确认邮箱。个人使用时建议关闭公开注册。网页仅提供登录。
3. 在 Vercel 导入此仓库，根目录选仓库根目录。使用 Node.js 24，保留 vercel.json 指定的安装命令、构建命令和输出目录。
4. 添加环境变量 VITE_SUPABASE_URL（形如 https://项目编号.supabase.co，末尾无斜杠）和 VITE_SUPABASE_PUBLISHABLE_KEY（以 sb_publishable_ 开头）。修改后重新部署。不要配置管理员密钥、用户密码或数据库密码。
5. 登录后先创建一篇测试笔记，等待保存成功，再在另一浏览器登录相同账号验证。已打开的页面用顶部“重新读取”更新。冲突时先复制草稿再重载。

该版本通过 Supabase Auth 和数据 API 直接访问 PostgreSQL。读取时加载当前用户的笔记，更新时校验版本号，删除使用软删除。尚未支持附件上传、桌面端云同步、自动增量刷新、离线编辑及拖拽排序。原有 Markdown 中的图片引用会保留，但本地图片不能在云端显示。

## 一次性导入

在仓库根目录运行以下 PowerShell 命令。第一步只读统计，未指定 --apply 不会上传。

~~~powershell
npm.cmd ci --prefix unified-notes
$db = Join-Path $env:LOCALAPPDATA 'com.tauri-app.desktop-record-pet\records.db'
node unified-notes/migrate.mjs $db
~~~

确认目标项目、账号和数据范围后再执行下方命令。导入会上传全部活动笔记的标题、正文、时间和来源、笔记文件夹及关联标签。注意检查正文内的隐私信息。不会上传任务、附件文件、AI 记录、设置。每批 30 条，已存在的 ID 包括已删除项都会跳过。失败可重跑，已有笔记的后续编辑不会通过重复导入同步。

~~~powershell
$env:VITE_SUPABASE_URL = Read-Host 'Supabase 项目 URL'
$env:VITE_SUPABASE_PUBLISHABLE_KEY = Read-Host 'Publishable key'
$env:PET_EMAIL = Read-Host '账号邮箱'
$secret = Read-Host '笔记账号密码' -AsSecureString
try {
  $env:PET_PASSWORD = [System.Net.NetworkCredential]::new('', $secret).Password
  node unified-notes/migrate.mjs $db --apply
} finally {
  Remove-Item Env:PET_PASSWORD
  $secret.Dispose()
}
~~~

## 本机原界面模式

仓库根目录运行 npm ci 和 npm ci --prefix unified-notes。执行 node unified-notes/build.mjs 后设置随机 PET_KEY（至少 32 字符），运行 node unified-notes/live.mjs，访问 http://127.0.0.1:8788/ 并输入密钥。页面默认不写回。密钥持有者有原库读写权限，勿公开。此模式与云端相互独立。

## 测试

进入 unified-notes 后运行 node --test test.mjs cloud.test.mjs。数据库隔离测试使用临时 PGlite 和模拟用户，不需要真实账号。

下面是早期独立 SQLite 演示服务的说明，和上述两个入口使用不同数据库。
# 随记 · 单用户集中笔记服务

使用 Node.js 24，无需安装依赖。PowerShell 进入本目录后运行

```powershell
node --test test.mjs
$env:NOTES_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$env:NOTES_TOKEN
node server.mjs
```

浏览器打开 http://127.0.0.1:8787 ，输入终端显示的密钥。请私下保存，重启时可重新设置。密钥拥有全库读写权限。网页只在内存中保存密钥。手动保存，刷新列表后点选笔记获取最新正文。发生冲突时先另存副本，再打开原文对照。

## 跨设备

在有持久磁盘的主机上运行一个服务实例。NOTES_DB 可指定独立 SQLite 文件的绝对路径，默认使用本目录 notes.sqlite。不要指向桌宠原库。服务只监听回环地址，PORT 默认 8787。可通过 SSH 隧道访问，在另一台电脑执行 `ssh -N -L 8787:127.0.0.1:8787 用户名@主机` 后打开同一回环网址。也可在主机上配置 HTTPS 反向代理。不要通过明文公网传输密钥。

## 导入桌宠笔记

先启动一次服务初始化目标库，再停止服务并备份目标库。完全退出桌宠后使用一致的 records.db 备份，运行 `node import.mjs "备份文件的完整路径"`。只读源库，仅导入活动 note 的 ID、标题、Markdown 正文及更新时间。已有 ID 一律跳过，包括已软删除项。附件文件、标签、文件夹和任务不会迁移，本地图片路径在其他设备上可能不可用。导入后重新启动服务。桌宠仍读写自己的本地库，导入为单次复制。

## AI 命令行入口

在能执行 Node 的助手环境中配置 NOTES_TOKEN 和可选 NOTES_URL（默认本机，可用 HTTPS）。先 list 再 get，更新时使用刚读取的版本号，遇到 409 时重新读取并合并。不要把密钥写进提示词。PowerShell 7 示例

```powershell
$OutputEncoding = [Text.Encoding]::UTF8
node notes.mjs list 关键词
node notes.mjs get ID
'{"title":"读书摘录","content":"# 第一章"}' | node notes.mjs create
'{"title":"读书摘录","content":"# 第一章\n补充内容"}' | node notes.mjs update ID 1
```

HTTP 接口使用 Bearer 密钥。GET /api/notes?q=关键词 返回摘要，POST 创建。GET、PUT、DELETE /api/notes/{id} 读取、完整替换或软删除。PUT 和 DELETE 的 JSON 必须携带 version。web_history 保存修改前版本，暂未提供恢复界面。请求体上限 2 MiB。
