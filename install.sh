#!/usr/bin/env bash
# cockpit-usb-passthrough 安装脚本
#
#   sudo ./install.sh              系统级安装（推荐）
#   ./install.sh --user            用户级安装（无需 root，便于试用/开发）
#   sudo ./install.sh --uninstall  卸载系统级安装
#   ./install.sh --user --uninstall 卸载用户级安装
#
# 也可以不克隆仓库，直接在终端一行安装（脚本会自动下载本仓库源码包）：
#   curl -fsSL https://raw.githubusercontent.com/Melieahs/cockpit-usb-passthrough/main/install.sh | sudo bash
set -euo pipefail

PKG_NAME="usb-passthrough"
SERVICE="usb-passthrough-cockpit-auto.service"

# 判断是否在源码目录内直接运行；否则（如 curl | bash）自动下载源码包后再安装
SELF_PATH="${BASH_SOURCE[0]:-}"
SRC_DIR=""
if [[ -n "$SELF_PATH" && -f "$SELF_PATH" ]]; then
  CANDIDATE_DIR="$(cd "$(dirname "$SELF_PATH")" 2>/dev/null && pwd || true)"
  if [[ -n "$CANDIDATE_DIR" && -f "$CANDIDATE_DIR/cockpit-usb-passthrough" && -f "$CANDIDATE_DIR/index.html" ]]; then
    SRC_DIR="$CANDIDATE_DIR"
  fi
fi

if [[ -z "$SRC_DIR" ]]; then
  REPO_TARBALL="${COCKPIT_USB_PASSTHROUGH_TARBALL:-https://github.com/Melieahs/cockpit-usb-passthrough/archive/refs/heads/main.tar.gz}"
  command -v tar >/dev/null 2>&1 || { echo "需要 tar 命令来解压源码包" >&2; exit 1; }
  TMP_SRC="$(mktemp -d "${TMPDIR:-/tmp}/cockpit-usb-passthrough.XXXXXX")"
  trap 'rm -rf "$TMP_SRC"' EXIT
  echo "==> 下载 cockpit-usb-passthrough 源码：$REPO_TARBALL"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$REPO_TARBALL" -o "$TMP_SRC/src.tar.gz" || { echo "下载失败：$REPO_TARBALL" >&2; exit 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$TMP_SRC/src.tar.gz" "$REPO_TARBALL" || { echo "下载失败：$REPO_TARBALL" >&2; exit 1; }
  else
    echo "需要 curl 或 wget 来下载源码" >&2
    exit 1
  fi
  mkdir -p "$TMP_SRC/src"
  tar -xzf "$TMP_SRC/src.tar.gz" -C "$TMP_SRC/src" --strip-components=1 || { echo "解压源码包失败" >&2; exit 1; }
  rc=0
  bash "$TMP_SRC/src/install.sh" "$@" || rc=$?
  exit "$rc"
fi

HELPER_SRC="${SRC_DIR}/cockpit-usb-passthrough"
UNIT_TEMPLATE="${SRC_DIR}/usb-passthrough-cockpit-auto.service.in"

usage() {
  cat <<EOF
用法：
  sudo ./install.sh               系统级安装（推荐；安装到 /usr/share/cockpit 与系统服务）
  ./install.sh --user             用户级安装（安装到 ~/.local，使用用户级 systemd 服务）
  sudo ./install.sh --uninstall   卸载系统级安装
  ./install.sh --user --uninstall 卸载用户级安装
EOF
}

MODE=""
ACTION="install"
for arg in "$@"; do
  case "$arg" in
    --user) MODE="user" ;;
    --system) MODE="system" ;;
    --uninstall) ACTION="uninstall" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$arg" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ -z "$MODE" ]]; then
  if [[ "${EUID}" -eq 0 ]]; then
    MODE="system"
  else
    echo "提示：未指定模式。系统级安装请使用：sudo $0；无需 root 的试用安装请使用：$0 --user" >&2
    exit 1
  fi
fi

if [[ "$MODE" == "system" && "${EUID}" -ne 0 ]]; then
  echo "系统级安装需要 root 权限：请使用 sudo $0，或使用 $0 --user 进行用户级安装。" >&2
  exit 1
fi

detect_libexecdir() {
  local dir
  for dir in /usr/local/libexec /usr/libexec /usr/local/lib/cockpit /usr/lib/cockpit; do
    if [[ -e "${dir}/cockpit-askpass" ]]; then
      echo "$dir"
      return 0
    fi
  done
  if [[ -d /usr/lib/cockpit ]]; then
    echo "/usr/lib/cockpit"
  else
    echo "/usr/libexec"
  fi
}

require_file() {
  [[ -f "$1" ]] || { echo "缺少文件：$1" >&2; exit 1; }
}

PYTHON_BIN="$(command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "需要 python3" >&2
  exit 1
fi

sed_escape() { printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'; }

# ------------------------------------------------------------------ 路径
# 若检测到原版 usb-passthrough-web，则与其共享 ~/.config/usb-passthrough-web/config.json 中的 auto 规则
SHARED_CONFIG=""
if [[ "$MODE" == "system" ]]; then
  COCKPIT_DIR="/usr/share/cockpit/${PKG_NAME}"
  LIBEXEC_DIR="$(detect_libexecdir)"
  HELPER_DEST="${LIBEXEC_DIR}/cockpit-usb-passthrough"
  UNIT_DEST="/etc/systemd/system/${SERVICE}"
  STATE_DIR="/var/lib/usb-passthrough-cockpit"
  ORIG_USER="${SUDO_USER:-}"
  ORIG_HOME=""
  if [[ -n "$ORIG_USER" && "$ORIG_USER" != "root" ]] && command -v getent >/dev/null 2>&1; then
    ORIG_HOME="$(getent passwd "$ORIG_USER" | cut -d: -f6 || true)"
  fi
  if [[ -n "$ORIG_HOME" ]]; then
    ORIG_DIR="${ORIG_HOME}/.config/usb-passthrough-web"
    if [[ -f "${ORIG_DIR}/config.json" || -d "$ORIG_DIR" ]] || command -v usb-passthrough-web >/dev/null 2>&1; then
      SHARED_CONFIG="${ORIG_DIR}/config.json"
    fi
  fi
  CONFIG_PATH="${SHARED_CONFIG:-${STATE_DIR}/config.json}"
else
  DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
  COCKPIT_DIR="${DATA_HOME}/cockpit/${PKG_NAME}"
  HELPER_DEST="${HOME}/.local/libexec/cockpit-usb-passthrough"
  UNIT_DEST="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user/${SERVICE}"
  ORIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/usb-passthrough-web"
  if [[ -f "${ORIG_DIR}/config.json" || -d "$ORIG_DIR" ]] || command -v usb-passthrough-web >/dev/null 2>&1; then
    SHARED_CONFIG="${ORIG_DIR}/config.json"
    CONFIG_PATH="$SHARED_CONFIG"
  else
    CONFIG_PATH="${XDG_CONFIG_HOME:-${HOME}/.config}/usb-passthrough-cockpit/config.json"
  fi
fi
ENV_CONFIG_LINE="Environment=\"USB_PASSTHROUGH_CONFIG=${CONFIG_PATH}\""
CONFIG_NOTE=""
if [[ -n "$SHARED_CONFIG" ]]; then
  CONFIG_NOTE="（与原版 usb-passthrough-web 共享自动规则）"
fi

for file in "$HELPER_SRC" "$UNIT_TEMPLATE" "$SRC_DIR/manifest.json" \
            "$SRC_DIR/index.html" "$SRC_DIR/index.css" "$SRC_DIR/index.js"; do
  require_file "$file"
done

# ------------------------------------------------------------------ 卸载
if [[ "$ACTION" == "uninstall" ]]; then
  if [[ "$MODE" == "system" ]]; then
    systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f "$UNIT_DEST"
    systemctl daemon-reload >/dev/null 2>&1 || true
    rm -rf "$COCKPIT_DIR"
    rm -f "$HELPER_DEST"
    if [[ -n "$SHARED_CONFIG" ]]; then
      echo "已卸载系统级插件。原版共享配置保留在 ${CONFIG_PATH}。"
    else
      echo "已卸载系统级插件。配置保留在 ${STATE_DIR}，如需删除请手动 rm -rf。"
    fi
  else
    systemctl --user disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f "$UNIT_DEST"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    rm -rf "$COCKPIT_DIR"
    rm -f "$HELPER_DEST"
    echo "已卸载用户级插件。配置保留在 ${CONFIG_PATH}，如需删除请手动 rm -rf。"
  fi
  exit 0
fi

# ------------------------------------------------------------------ 安装
command -v virsh >/dev/null 2>&1 || echo "警告：未找到 virsh，请先安装 libvirt。" >&2
command -v lsusb >/dev/null 2>&1 || echo "提示：未找到 lsusb（usbutils），将回退到 sysfs 读取设备名称。" >&2
if ! id -nG | tr ' ' '\n' | grep -qx libvirt; then
  echo "提示：当前用户不在 libvirt 组；若不在 Cockpit 中启用管理员访问，可能无权操作虚拟机。" >&2
fi

install -d -m 0755 "$COCKPIT_DIR" "$(dirname "$HELPER_DEST")" "$(dirname "$UNIT_DEST")"
if [[ -n "$SHARED_CONFIG" && "$MODE" == "user" ]]; then
  install -d -m 0755 "$(dirname "$SHARED_CONFIG")"
fi
install -m 0755 "$HELPER_SRC" "$HELPER_DEST"
install -m 0644 "$SRC_DIR/index.html" "$COCKPIT_DIR/index.html"
install -m 0644 "$SRC_DIR/index.css" "$COCKPIT_DIR/index.css"
install -m 0644 "$SRC_DIR/index.js" "$COCKPIT_DIR/index.js"

if [[ "$MODE" == "system" ]]; then
  install -d -m 0755 "$STATE_DIR"
  # 共享原版配置时，确保配置目录存在并归属桌面用户
  if [[ -n "$SHARED_CONFIG" ]]; then
    ORIG_DIR="$(dirname "$SHARED_CONFIG")"
    if [[ ! -d "$ORIG_DIR" && -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
      install -d -m 0755 -o "$SUDO_USER" -g "$(id -gn "$SUDO_USER")" "$ORIG_DIR" 2>/dev/null \
        || install -d -m 0755 "$ORIG_DIR"
    fi
  fi
  if [[ -n "$SHARED_CONFIG" ]]; then
    "$PYTHON_BIN" - "$SRC_DIR/manifest.json" "$COCKPIT_DIR/manifest.json" "$CONFIG_PATH" <<'PY'
import json
import sys

src, dst, config_path = sys.argv[1:4]
with open(src, encoding="utf-8") as f:
    manifest = json.load(f)
manifest.setdefault("config", {})["configPath"] = config_path
with open(dst, "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
    f.write("\n")
PY
  else
    install -m 0644 "$SRC_DIR/manifest.json" "$COCKPIT_DIR/manifest.json"
  fi
  chmod 0644 "$COCKPIT_DIR/manifest.json"
  sed -e "s|@PYTHON@|${PYTHON_BIN}|g" \
      -e "s|@HELPER@|${HELPER_DEST}|g" \
      -e "s|@ENV_CONFIG@|$(sed_escape "$ENV_CONFIG_LINE")|g" \
      "$UNIT_TEMPLATE" > "$UNIT_DEST"
  chmod 0644 "$UNIT_DEST"

  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || true
    # 升级时也要重启已在运行的旧进程，使其读取新助手和新的配置路径
    if systemctl enable "$SERVICE" >/dev/null 2>&1 && systemctl restart "$SERVICE"; then
      :
    else
      echo "警告：后台自动直通服务启动失败；可稍后运行：systemctl restart ${SERVICE}" >&2
    fi
  fi

  cat <<EOF
已安装系统级插件：
  插件文件：${COCKPIT_DIR}
  后端助手：${HELPER_DEST}
  后台服务：${UNIT_DEST}
  自动直通配置：${CONFIG_PATH}${CONFIG_NOTE}

打开 Cockpit，在菜单「系统」中点击「USB 直通」。
如果切换自动/固定直通时提示权限不足，请在 Cockpit 顶部开启「管理员访问」。
EOF
else
  # 用户级安装：改写 manifest.json，指向用户目录里的助手与配置
  "$PYTHON_BIN" - "$SRC_DIR/manifest.json" "$COCKPIT_DIR/manifest.json" \
    "$HELPER_DEST" "$CONFIG_PATH" <<'PY'
import json
import sys

src, dst, helper, config_path = sys.argv[1:5]
with open(src, encoding="utf-8") as f:
    manifest = json.load(f)
config = manifest.setdefault("config", {})
config["helper"] = helper
config["configPath"] = config_path
config["superuser"] = False
with open(dst, "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
    f.write("\n")
PY
  chmod 0644 "$COCKPIT_DIR/manifest.json"

  sed -e "s|@PYTHON@|${PYTHON_BIN}|g" \
      -e "s|@HELPER@|${HELPER_DEST}|g" \
      -e "s|@ENV_CONFIG@|$(sed_escape "$ENV_CONFIG_LINE")|g" \
      -e "s|WantedBy=multi-user.target|WantedBy=default.target|g" \
      "$UNIT_TEMPLATE" > "$UNIT_DEST"
  chmod 0644 "$UNIT_DEST"

  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload || true
    # 升级时也要重启已在运行的旧进程，使其读取新助手和新的配置路径
    if systemctl --user enable "$SERVICE" >/dev/null 2>&1 && systemctl --user restart "$SERVICE"; then
      :
    else
      echo "警告：用户级后台自动直通服务启动失败；可稍后运行：systemctl --user restart ${SERVICE}" >&2
    fi
  else
    echo "警告：无法连接用户级 systemd，自动直通后台服务未启动。" >&2
  fi

  cat <<EOF
已安装用户级插件：
  插件文件：${COCKPIT_DIR}
  后端助手：${HELPER_DEST}
  后台服务：${UNIT_DEST}
  自动直通配置：${CONFIG_PATH}${CONFIG_NOTE}

重新登录 Cockpit 后，在菜单「系统」中点击「USB 直通」。
用户级安装以当前用户身份运行 virsh，需要当前用户在 libvirt 组中。
EOF
fi
