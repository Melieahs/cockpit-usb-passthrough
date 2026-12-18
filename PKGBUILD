# Maintainer: cockpit-usb-passthrough contributors
pkgname=cockpit-usb-passthrough
pkgver=1.1.0
pkgrel=1
pkgdesc="Cockpit plugin to manage USB passthrough for KVM/libvirt virtual machines"
arch=('any')
url="https://github.com/Melieahs/usb-passthrough-web"
license=('MIT')
depends=('cockpit' 'libvirt' 'python')
optdepends=('usbutils: 使用 lsusb 获取更友好的设备名称')
backup=()
source=("manifest.json"
        "index.html"
        "index.css"
        "index.js"
        "cockpit-usb-passthrough"
        "usb-passthrough-cockpit-auto.service.in"
        "README.md"
        "LICENSE")
sha256sums=('SKIP'
            'SKIP'
            'SKIP'
            'SKIP'
            'SKIP'
            'SKIP'
            'SKIP'
            'SKIP')

package() {
  install -Dm755 "$srcdir/cockpit-usb-passthrough" \
    "$pkgdir/usr/lib/cockpit/cockpit-usb-passthrough"

  install -Dm644 "$srcdir/manifest.json" \
    "$pkgdir/usr/share/cockpit/usb-passthrough/manifest.json"
  install -Dm644 "$srcdir/index.html" \
    "$pkgdir/usr/share/cockpit/usb-passthrough/index.html"
  install -Dm644 "$srcdir/index.css" \
    "$pkgdir/usr/share/cockpit/usb-passthrough/index.css"
  install -Dm644 "$srcdir/index.js" \
    "$pkgdir/usr/share/cockpit/usb-passthrough/index.js"

  install -d "$pkgdir/var/lib/usb-passthrough-cockpit"

  sed -e "s|@PYTHON@|/usr/bin/python3|g" \
      -e "s|@HELPER@|/usr/lib/cockpit/cockpit-usb-passthrough|g" \
      -e "s|@ENV_CONFIG@|Environment=\"USB_PASSTHROUGH_CONFIG=/var/lib/usb-passthrough-cockpit/config.json\"|g" \
      -e "s|WantedBy=multi-user.target|WantedBy=multi-user.target|g" \
      "$srcdir/usb-passthrough-cockpit-auto.service.in" \
      > "$srcdir/usb-passthrough-cockpit-auto.service"
  install -Dm644 "$srcdir/usb-passthrough-cockpit-auto.service" \
    "$pkgdir/usr/lib/systemd/system/usb-passthrough-cockpit-auto.service"

  install -Dm644 "$srcdir/README.md" \
    "$pkgdir/usr/share/doc/$pkgname/README.md"
  install -Dm644 "$srcdir/LICENSE" \
    "$pkgdir/usr/share/licenses/$pkgname/LICENSE"
}

post_install() {
  cat <<'MSG'
==> cockpit-usb-passthrough 已安装。重新加载 Cockpit 后即可在「系统 → USB 直通」使用。
    可选：启用自动直通后台服务（在页面中开启第一条自动规则时也会自动尝试启用）：
      sudo systemctl enable --now usb-passthrough-cockpit-auto.service
MSG
}

pre_remove() {
  cat <<'MSG'
==> 提示：自动直通配置 /var/lib/usb-passthrough-cockpit/ 不会被自动删除。
==> 如需停止后台服务：sudo systemctl disable --now usb-passthrough-cockpit-auto.service
MSG
}
