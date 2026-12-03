# Windows 控制面板

双击项目根目录中的 `ComicLauncher.exe` 会在后台启动 `server.js`，并直接驻留系统托盘，不显示控制面板或浏览器。单击托盘图标可以打开控制面板，双击托盘图标可以打开漫画库。关闭或最小化面板只会再次隐藏到系统托盘，漫画服务会继续运行；需要完全退出时，请使用托盘菜单中的“退出程序”。

程序已经在托盘运行时，再次启动 `ComicLauncher.exe` 会直接退出，不会唤出控制面板或创建第二个实例。

## 控制面板功能

- 启动、重启和优雅停止后台服务。
- 实时显示运行状态、监听端口、进程 PID、运行时间、CPU 和内存占用。
- 开启或关闭局域网访问，修改监听端口；设置保存后会自动重启服务。
- 局域网设备只拥有浏览和阅读权限；目录、元数据、移动和删除等管理操作仅允许本机执行。
- 查看、导出、清理运行日志，日志保存在 `data/logs/`。
- 设置登录 Windows 后自动在托盘启动。
- 面板支持系统原生拖动和缩放，关闭后可从托盘重新显示。

## 托盘操作

- 单击托盘图标：显示控制面板。
- 双击托盘图标：打开漫画库首页。
- 右键菜单：显示/隐藏面板、打开漫画库、启动/重启/停止服务、切换局域网访问、切换开机自启、打开日志目录和退出程序。

## 配置

控制面板保留并更新 `data/config.json` 中的以下字段：

```json
{
  "accessMode": "local",
  "port": 9000,
  "publicAccess": {
    "enabled": false,
    "allowedHosts": []
  }
}
```

- `accessMode` 为 `local` 时仅监听本机，设为 `lan` 时允许局域网访问。
- `port` 为 `1024` 到 `65535` 之间的监听端口。
- `publicAccess.enabled` 开启后，仅允许 `allowedHosts` 中列出的公网 IP 或域名，并始终使用只读权限。
- 公网穿透工具必须保留原始 `Host`，不能重写为 `localhost`。

其他漫画目录、分类模式和封面配置不会被控制面板覆盖。也可以把 Windows 版 `node.exe` 放到项目根目录，控制面板会优先使用它；否则使用系统 PATH 中的 Node.js。

修改 `tools/ComicLauncher.cs` 后运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\build-launcher.ps1
```
