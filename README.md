# 练声日记

轻量 HTML 练声页和老师收听页。个人练习链接使用高强度随机能力密钥；老师链接只读，只包含选中提交的当天录音。

这份公开源码没有练习音频、私人录音、数据库内容或个人访问密钥。数据库连接由部署环境通过 `DATABASE_URL` 提供，原练习曲通过授权接口单独导入私有数据存储。

练习页优先播放经过校验的 96 kbps MP3 副本。部署时可从私有 `tracks/mobile/` 导入这些副本，或使用授权接口 `/api/practice/track/{id}/mobile` 上传。没有副本的曲目仍使用原有播放文件。两类练习文件均长期保留，作业录音才按 72 小时清理。

构建运行：`npm ci`、`npm run build`、`npm start`。Replit 运行配置使用 8787 端口及持久 PostgreSQL。GitHub Pages 的 `docs` 目录是独立的合成音试听页。

通用 Docker 部署同样使用 8787 端口和私有 PostgreSQL。设置 `DATABASE_URL`、`VOCAL_PUBLIC_ORIGIN` 和 `VOCAL_OWNER_TOKEN_HASH`。另生成独立的 `VOCAL_MEDIA_SECRET`，使授权浏览器可分段播放伴奏。密钥值应存到托管平台的运行环境，练习音频通过授权接口导入。
