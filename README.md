# cockpit-usb-passthrough

把 [usb-passthrough-web](https://github.com/Melieahs/usb-passthrough-web) 的功能做成
**Cockpit 插件**：在 Cockpit 里直接管理 KVM / libvirt 虚拟机的 USB 直通，
不需要再单独运行一个带密码登录的 Web 服务。

![USB 直通界面（浅色主题）](docs/screenshot-light.png)

<details>
<summary>深色主题预览</summary>

![USB 直通界面（深色主题）](docs/screenshot-dark.png)

</details>

## 功能

- **多虚拟机**：下拉选择目标虚拟机，实时显示运行状态
- **直通 / 拔出**：一次性热插拔（`virsh attach-device / detach-device --live`）
- **自动**：设备一插上就自动直通到该虚拟机（后台服务每 2 秒扫描，规则按虚拟机保存）
- **固定**：把设备写进虚拟机的持久配置，开机自动挂载（开启前有风险确认）

和原版 usb-passthrough-web 相比：

| | usb-passthrough-web | cockpit-usb-passthrough |
| --- | --- | --- |
| 访问控制 | 自带密码登录 + 自建 HTTP 服务 | 复用 Cockpit 登录与管理员提权（sudo/pkexec） |
| 部署 | 单独安装、启动用户 systemd 服务 | 一个 Cockpit 包 + 一个后端助手（+ 自动直通服务） |
| 界面 | 独立深色页面 | 融入 Cockpit 的菜单、浅色/深色主题自适应 |
| 安全细节 | 在 `/tmp` 写可预测文件名的 XML；用 `innerHTML` 渲染设备名 | 私有临时目录 + `mkstemp`；全部 `textContent` 渲染 |
| 配置写入 | 直接写文件 | 文件锁 + 原子替换，兼容并发 |
| 权限提示 | 无 | 权限不足时明确提示在 Cockpit 开启「管理员访问」 |

## 安装

### 一行命令安装（推荐）

系统级安装（需要输入 sudo 密码）：

```bash
curl -fsSL https://raw.githubusercontent.com/Melieahs/cockpit-usb-passthrough/main/install.sh | sudo bash
```

用户级安装（无需 root，当前用户需在 `libvirt` 组）：

```bash
curl -fsSL https://raw.githubusercontent.com/Melieahs/cockpit-usb-passthrough/main/install.sh | bash -s -- --user
```

脚本会自动下载本仓库源码包并完成安装，无需先克隆仓库。

一行命令卸载（系统级 / 用户级）：

```bash
curl -fsSL https://raw.githubusercontent.com/Melieahs/cockpit-usb-passthrough/main/install.sh | sudo bash -s -- --uninstall
curl -fsSL https://raw.githubusercontent.com/Melieahs/cockpit-usb-passthrough/main/install.sh | bash -s -- --user --uninstall
```

### 方式一：本地脚本（系统级）

```bash
git clone https://github.com/Melieahs/cockpit-usb-passthrough.git
cd cockpit-usb-passthrough
sudo ./install.sh
```

脚本会：

1. 检测 Cockpit 的 `libexecdir`（Arch: `/usr/lib/cockpit`，Fedora: `/usr/libexec`）
2. 安装后端助手 `cockpit-usb-passthrough`
3. 把前端文件安装到 `/usr/share/cockpit/usb-passthrough/`
4. 安装并启用后台自动直通服务 `usb-passthrough-cockpit-auto.service`
5. 创建状态目录 `/var/lib/usb-passthrough-cockpit/`

卸载：

```bash
sudo ./install.sh --uninstall
```

### 方式二：本地脚本（用户级，无需 root）

```bash
./install.sh --user
```

安装到 `~/.local/share/cockpit/usb-passthrough/`、`~/.local/libexec/` 和用户级 systemd 服务，
配置在 `~/.config/usb-passthrough-cockpit/config.json`。这种方式以当前用户身份执行 `virsh`，
需要当前用户在 `libvirt` 组中。

卸载：

```bash
./install.sh --user --uninstall
```

### 方式三：Arch Linux 打包

```bash
makepkg -f
sudo pacman -U cockpit-usb-passthrough-*.pkg.tar.zst
sudo systemctl enable --now usb-passthrough-cockpit-auto.service  # 可选
```

依赖：`cockpit`、`libvirt`、`python`；可选 `usbutils`（提供 `lsusb`，缺失时回退读取 sysfs）。

安装后重新登录 Cockpit，在左侧菜单「系统」里点击 **USB 直通**。

## 使用

1. 选择目标虚拟机（已关机的虚拟机会标注「未运行」）
2. 在设备列表里操作：

| 列 | 说明 |
| --- | --- |
| **状态** | 「已直通」表示该设备当前在虚拟机里；「在主机上」表示未直通 |
| **自动** | 打开后，设备一插上就自动直通到当前虚拟机 |
| **固定** | 写进虚拟机持久配置，开机自动挂载（开启前会弹出确认） |
| **直通 / 拔出** | 立即热插拔，重启虚拟机后失效；虚拟机未运行时不可用 |

「固定」慎用：设备不在主机上时，虚拟机会**启动失败**（libvirt 找不到设备）。
插拔频繁的设备（手机、U 盘）用「自动」；长期插着的（键盘、网卡、声卡）才用「固定」。

### 管理员访问

- 读取虚拟机/设备列表、热插拔：助手优先以 root 身份运行（Cockpit 的 superuser 通道）；
  没有提权时，如果当前用户在 `libvirt` 组里也能工作。
- 写入自动直通配置（`/var/lib/usb-passthrough-cockpit/config.json`）需要特权。
  如果提示权限不足，在 Cockpit 顶部打开「管理员访问」后重试即可。
- 开启第一条自动规则时，助手会自动尝试 `systemctl enable --now usb-passthrough-cockpit-auto.service`；
  如果服务未运行，页面顶部会显示提示和「启动服务」按钮。

## 配置与后台服务

自动直通规则默认保存在 `/var/lib/usb-passthrough-cockpit/config.json`（可用环境变量
`USB_PASSTHROUGH_CONFIG` 覆盖路径）；如果同时安装了原版独立版 `usb-passthrough-web`，
安装脚本会自动改为与其共享 `~/.config/usb-passthrough-web/config.json`（见下节）：

```json
{
  "auto": {
    "win11": ["174c:0c1d"],
    "ubuntu": ["046d:c52b"]
  }
}
```

### 与原版 usb-passthrough-web 共享自动直通

同时使用本插件和原版独立版时，安装脚本会自动检测原版的
`~/.config/usb-passthrough-web/config.json`（系统级安装通过 `SUDO_USER` 的主目录，
用户级安装使用当前用户），并把插件配置路径指向它：

- 两个界面读写同一份 `auto` 规则并保持同步；插件只修改 `auto`，原版的 `port`、`bind`、
  `vm`、`password`、`secret` 等字段原样保留。
- 双方共用 `<config>.lock` 文件锁并原子写入；插件以 root 身份写入时会保留原文件所有者和权限。
- 插件后台服务通过 `USB_PASSTHROUGH_CONFIG` 读取同一份配置；原版检测到插件后台服务正在运行
  且使用同一配置时，会让出自动直通扫描，避免两个守护进程重复挂载；插件服务未运行时仍由原版负责自动直通。
- 如果之前已经装过插件或原版，升级后重新运行一次插件安装命令即可生效。

后台服务 `usb-passthrough-cockpit-auto.service` 运行：

```bash
python3 <libexecdir>/cockpit-usb-passthrough auto-daemon
```

默认每 2 秒扫描一次；调试时可用 `USB_PASSTHROUGH_INTERVAL=0.5` 调整间隔。
日志在 journald：`journalctl -u usb-passthrough-cockpit-auto.service -f`。

## 目录结构

```
cockpit-usb-passthrough/
├── manifest.json                          # Cockpit 包清单（菜单、关键词、助手路径）
├── index.html / index.css / index.js      # 前端（无构建步骤，纯静态资源）
├── cockpit-usb-passthrough                # 后端助手 + 自动直通守护进程（Python 标准库）
├── usb-passthrough-cockpit-auto.service.in
├── install.sh                             # 安装 / 卸载脚本（系统级 & 用户级）
├── PKGBUILD                               # Arch Linux 打包
├── docs/                                  # 界面截图
├── tests/
│   ├── test_helper.py                     # 后端单元测试（mock virsh/lsusb/systemctl）
│   └── ui/                                # 无头 Firefox 端到端界面测试 + mock Cockpit
└── README.md / LICENSE
```

### 后端接口

前端通过 `cockpit.spawn([HELPER, ...args], { superuser: "try" })` 调用助手，所有命令输出 JSON：

| 命令 | 作用 |
| --- | --- |
| `vms` | 列出虚拟机、运行状态、自动直通服务状态 |
| `devices --vm VM` | 列出主机 USB 设备及 `attached/fixed/auto` 标记 |
| `attach / detach --vm VM --id VID:PID` | 热插拔直通 / 拔出 |
| `auto --vm VM --id VID:PID --on 1\|0` | 增删自动直通规则（必要时启动后台服务） |
| `fixed --vm VM --id VID:PID --on 1\|0` | 增删持久配置里的 USB hostdev（`virsh define`） |
| `service-start` | 启用并启动自动直通后台服务 |
| `auto-daemon` | 自动直通守护进程（由 systemd 运行） |

## 开发与测试

后端单元测试（只用标准库，测试中 mock 了 `virsh` / `lsusb` / `systemctl`）：

```bash
python3 -m unittest discover -s tests -v
node --check index.js
```

端到端界面测试（真实前端 + 真实后端助手 + mock libvirt，通过无头 Firefox 驱动，
会用严格 CSP 加载页面，覆盖直通/拔出、自动、固定确认框、关机虚拟机、服务提示、错误重试、
XSS 安全、iframe 主题同步等）：

```bash
cd tests/ui
npm install
# 需要系统里有 Firefox；非 /usr/bin/firefox 时设置 FIREFOX_BIN=/path/to/firefox
node ui_test.js
```

测试截图会输出到 `tests/ui/shots/`（已加入 `.gitignore`）。

开发时可以把 `~/.local/share/cockpit` 指向工作目录（或用 `./install.sh --user` 安装后直接刷新 Cockpit）。
Cockpit 对 `/usr/share/cockpit` 下的包会按校验和强缓存；开发时用用户目录安装改动会立即生效。

## 已知限制

- 同一个 `VID:PID` 有多个设备时只能按 `VID:PID` 操作（libvirt 的 vendor/product 匹配限制）
- 设备在快充 / 刷机等模式下 `VID:PID` 会变化，需要重新勾选
- 直通后主机看不到该设备；拔出后几秒内会回到主机
- 「固定」写入的是 `virsh define` 后的 XML，libvirt 会规范化 XML 格式（内容不变）

## 许可

MIT，见 [LICENSE](LICENSE)。功能与部分实现思路来自
[Melieahs/usb-passthrough-web](https://github.com/Melieahs/usb-passthrough-web)。
