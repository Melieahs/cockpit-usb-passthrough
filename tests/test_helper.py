#!/usr/bin/env python3
"""cockpit-usb-passthrough 后端助手的单元测试（使用 mock 的 virsh / lsusb / systemctl）。

运行：python3 -m unittest discover -s tests -v
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HELPER = ROOT / "cockpit-usb-passthrough"

MOCK_VIRSH = r'''#!{python}
import os, re, sys
from pathlib import Path

STATE = Path(os.environ["MOCK_DIR"])
args = sys.argv[1:]
with open(STATE / "virsh.log", "a", encoding="utf-8") as f:
    f.write(" ".join(args) + "\n")
if len(args) >= 2 and args[0] == "-c":
    args = args[2:]
if not args:
    sys.exit(2)
cmd, rest = args[0], args[1:]

def die(msg, code=1):
    sys.stderr.write("error: " + msg + "\n")
    sys.exit(code)

def running_names():
    p = STATE / "running"
    return set(p.read_text().split()) if p.exists() else set()

def vms_dir():
    return STATE / "inactive"

def vm_names():
    return sorted(p.stem for p in vms_dir().glob("*.xml"))

def xml_path(vm, inactive):
    if vm not in vm_names():
        die("failed to get domain '%s'" % vm)
    if not inactive and vm in running_names():
        return STATE / "live" / (vm + ".xml")
    return vms_dir() / (vm + ".xml")

def norm(s):
    try:
        return "%04x" % int(s, 16)
    except ValueError:
        return None

def block_ids(block):
    v = re.search(r"<vendor\s+id=['\"]([^'\"]+)['\"]", block)
    p = re.search(r"<product\s+id=['\"]([^'\"]+)['\"]", block)
    if not v or not p:
        return None
    return norm(v.group(1)), norm(p.group(1))

if cmd == "list":
    if (STATE / "fail_list").exists():
        die("failed to connect to the hypervisor: Permission denied")
    names = vm_names()
    if "--state-running" in rest:
        names = [n for n in names if n in running_names()]
    for name in names:
        print(name)
    sys.exit(0)

if cmd == "dumpxml":
    inactive = "--inactive" in rest
    names = [a for a in rest if not a.startswith("--")]
    if not names:
        die("missing domain")
    path = xml_path(names[-1], inactive)
    sys.stdout.write(path.read_text())
    sys.exit(0)

if cmd in ("attach-device", "detach-device"):
    positional = [a for a in rest if not a.startswith("--")]
    vm, path = positional[0], positional[1]
    if vm not in running_names():
        die("domain is not running")
    block = Path(path).read_text()
    target = STATE / "live" / (vm + ".xml")
    xml = target.read_text()
    if cmd == "attach-device":
        want = block_ids(block)
        pat = re.compile(r"<hostdev\b[^>]*\btype=['\"]usb['\"][^>]*>.*?</hostdev>", re.S)
        if any(block_ids(m.group(0)) == want for m in pat.finditer(xml)):
            die("device is already attached")
        xml = xml.replace("  </devices>", "    " + block.strip() + "\n  </devices>", 1)
        target.write_text(xml)
        print("Device attached successfully")
    else:
        want = block_ids(block)
        pat = re.compile(r"[ \t]*<hostdev\b[^>]*\btype=['\"]usb['\"][^>]*>.*?</hostdev>\n?", re.S)
        found = [False]
        def repl(m):
            if block_ids(m.group(0)) == want:
                found[0] = True
                return ""
            return m.group(0)
        xml = pat.sub(repl, xml)
        if not found[0]:
            die("device not found")
        target.write_text(xml)
        print("Device detached successfully")
    sys.exit(0)

if cmd == "define":
    if not rest:
        die("missing file")
    src = Path(rest[0])
    text = src.read_text()
    m = re.search(r"<name>([^<]+)</name>", text)
    if not m:
        die("missing domain name")
    name = m.group(1)
    (STATE / "last_defined.xml").write_text(text)
    (vms_dir() / (name + ".xml")).write_text(text)
    print("Domain '%s' defined from %s" % (name, src))
    sys.exit(0)

die("unsupported mock virsh command: " + " ".join(args))
'''

MOCK_LSUSB = r'''#!{python}
import os, sys
from pathlib import Path
sys.stdout.write((Path(os.environ["MOCK_DIR"]) / "lsusb.txt").read_text())
'''

MOCK_SYSTEMCTL = r'''#!{python}
import os, sys
from pathlib import Path

STATE = Path(os.environ["MOCK_DIR"])
args = sys.argv[1:]
with open(STATE / "systemctl.log", "a", encoding="utf-8") as f:
    f.write(" ".join(args) + "\n")
if args and args[0] == "--user":
    args = args[1:]
if not args:
    sys.exit(2)
action, rest = args[0], args[1:]
if action == "cat":
    sys.exit(0 if (STATE / "unit_available").exists() else 1)
if action == "is-active":
    if (STATE / "unit_active").exists():
        print("active")
        sys.exit(0)
    print("inactive")
    sys.exit(3)
if action == "enable":
    if not (STATE / "unit_available").exists():
        sys.stderr.write("Failed to enable unit: Unit file does not exist.\n")
        sys.exit(1)
    (STATE / "unit_active").write_text("1\n")
    print("Created symlink.")
    sys.exit(0)
sys.exit(0)
'''

INACTIVE_WIN11 = """<domain type='kvm' xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0'>
  <name>win11</name>
  <devices>
    <disk type='file' device='disk'/>
    <hostdev mode='subsystem' type='pci' managed='yes'>
      <source>
        <address domain='0x0000' bus='0x01' slot='0x00' function='0x0'/>
      </source>
    </hostdev>
    <hostdev mode='subsystem' type='usb' managed='yes'>
      <source>
        <vendor id='0x0a12'/>
        <product id='0x0001'/>
      </source>
    </hostdev>
  </devices>
  <qemu:commandline>
    <qemu:arg value='-cpu'/>
  </qemu:commandline>
</domain>
"""

LIVE_WIN11 = """<domain type='kvm' id='1'>
  <name>win11</name>
  <devices>
    <hostdev mode='subsystem' type='usb' managed='yes'>
      <source>
        <vendor id='0x0a12'/>
        <product id='0x0001'/>
      </source>
    </hostdev>
  </devices>
</domain>
"""

INACTIVE_MACOS = """<domain type='kvm'>
  <name>macos</name>
  <devices>
  </devices>
</domain>
"""

LSUSB_TXT = """Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub
Bus 001 Device 002: ID 0a12:0001 Cambridge Silicon Radio, Ltd Bluetooth Dongle (HCI mode)
Bus 001 Device 003: ID 046d:C548 Logitech, Inc. Logi Bolt Receiver
Bus 002 Device 004: ID 1a86:8095 QinHeng Electronics USB Hub
Bus 003 Device 005: ID 1d6b:0003 Linux Foundation 3.0 root hub
"""


class HelperTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bin_dir = Path(tempfile.mkdtemp(prefix="usbpt-bin-"))
        for name, content in (("virsh", MOCK_VIRSH), ("lsusb", MOCK_LSUSB), ("systemctl", MOCK_SYSTEMCTL)):
            path = cls.bin_dir / name
            path.write_text(content.format(python=sys.executable))
            path.chmod(path.stat().st_mode | stat.S_IXUSR)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.bin_dir, ignore_errors=True)

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="usbpt-test-"))
        self.state = self.tmp / "state"
        (self.state / "inactive").mkdir(parents=True)
        (self.state / "live").mkdir()
        (self.state / "inactive" / "win11.xml").write_text(INACTIVE_WIN11)
        (self.state / "inactive" / "macos.xml").write_text(INACTIVE_MACOS)
        (self.state / "live" / "win11.xml").write_text(LIVE_WIN11)
        (self.state / "live" / "macos.xml").write_text(INACTIVE_MACOS)
        (self.state / "running").write_text("win11\n")
        (self.state / "lsusb.txt").write_text(LSUSB_TXT)
        self.config = self.tmp / "config" / "config.json"
        self.env = dict(os.environ)
        self.env.update({
            "PATH": str(self.bin_dir),
            "MOCK_DIR": str(self.state),
            "USB_PASSTHROUGH_CONFIG": str(self.config),
        })
        self.env.pop("USB_PASSTHROUGH_INTERVAL", None)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ------------------------------------------------------------ helpers
    def call(self, *args, env=None, timeout=20):
        proc = subprocess.run(
            [sys.executable, str(HELPER), *args],
            capture_output=True, text=True, env=env or self.env, timeout=timeout,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        try:
            return json.loads(proc.stdout)
        except ValueError:
            self.fail(f"helper 输出不是 JSON: {proc.stdout!r} stderr={proc.stderr!r}")

    def virsh_log(self):
        path = self.state / "virsh.log"
        return path.read_text() if path.exists() else ""

    # ------------------------------------------------------------ vms
    def test_vms_lists_all_and_running_state(self):
        out = self.call("vms")
        self.assertTrue(out["ok"])
        self.assertEqual(out["vms"], [
            {"name": "macos", "running": False},
            {"name": "win11", "running": True},
        ])
        self.assertEqual(out["autoDaemon"], {"available": False, "active": False, "scope": None})

    def test_vms_reports_virsh_error(self):
        (self.state / "fail_list").write_text("1")
        out = self.call("vms")
        self.assertFalse(out["ok"])
        self.assertIn("Permission denied", out["msg"])

    # ------------------------------------------------------------ devices
    def test_devices_flags_and_root_hub_filtered(self):
        out = self.call("devices", "--vm", "win11")
        self.assertTrue(out["ok"])
        self.assertTrue(out["running"])
        self.assertEqual([d["id"] for d in out["devices"]], ["0a12:0001", "046d:c548", "1a86:8095"])
        by_id = {d["id"]: d for d in out["devices"]}
        self.assertEqual(by_id["0a12:0001"]["attached"], True)
        self.assertEqual(by_id["0a12:0001"]["fixed"], True)
        self.assertEqual(by_id["046d:c548"]["attached"], False)
        self.assertEqual(by_id["046d:c548"]["fixed"], False)
        self.assertEqual(by_id["046d:c548"]["auto"], False)
        self.assertEqual(by_id["046d:c548"]["name"], "Logitech, Inc. Logi Bolt Receiver")
        self.assertEqual(by_id["046d:c548"]["bus"], "001")
        self.assertEqual(by_id["046d:c548"]["device"], "003")
        # 大写 ID 被规范化为小写
        self.assertIn("046d:c548", by_id)

    def test_devices_stopped_vm_lists_host_devices_unattached(self):
        out = self.call("devices", "--vm", "macos")
        self.assertTrue(out["ok"])
        self.assertFalse(out["running"])
        self.assertEqual(len(out["devices"]), 3)
        for dev in out["devices"]:
            self.assertFalse(dev["attached"])
            self.assertFalse(dev["fixed"])

    def test_devices_unknown_vm(self):
        out = self.call("devices", "--vm", "nope")
        self.assertFalse(out["ok"])
        self.assertEqual(out["msg"], "虚拟机不存在")

    # ------------------------------------------------------------ attach / detach
    def test_attach_and_detach(self):
        out = self.call("attach", "--vm", "win11", "--id", "046d:c548")
        self.assertTrue(out["ok"], out)
        self.assertIn("已直通", out["msg"])
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertTrue(devs["046d:c548"]["attached"])

        out = self.call("detach", "--vm", "win11", "--id", "046d:c548")
        self.assertTrue(out["ok"], out)
        self.assertIn("已从虚拟机拔出", out["msg"])
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertFalse(devs["046d:c548"]["attached"])

    def test_attach_rejects_bad_input(self):
        out = self.call("attach", "--vm", "win11", "--id", "046d:c548")
        self.assertTrue(out["ok"])  # 先挂上
        out = self.call("attach", "--vm", "win11", "--id", "not-an-id")
        self.assertFalse(out["ok"])
        self.assertIn("格式错误", out["msg"])
        out = self.call("attach", "--vm", "nope", "--id", "046d:c548")
        self.assertFalse(out["ok"])
        self.assertEqual(out["msg"], "虚拟机不存在")
        out = self.call("attach", "--vm", "macos", "--id", "046d:c548")
        self.assertFalse(out["ok"])
        self.assertIn("未运行", out["msg"])

    # ------------------------------------------------------------ auto rules
    def test_auto_toggle_updates_config_and_tries_service(self):
        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1")
        self.assertTrue(out["ok"], out)
        self.assertEqual(json.loads(self.config.read_text())["auto"], {"win11": ["046d:c548"]})
        # 重复开启不会重复添加
        self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1")
        self.assertEqual(json.loads(self.config.read_text())["auto"], {"win11": ["046d:c548"]})
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertTrue(devs["046d:c548"]["auto"])

        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "0")
        self.assertTrue(out["ok"])
        self.assertEqual(json.loads(self.config.read_text())["auto"], {})
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertFalse(devs["046d:c548"]["auto"])

    def test_auto_preserves_shared_original_config(self):
        self.config.parent.mkdir(parents=True, exist_ok=True)
        original = {
            "port": 8765,
            "bind": "0.0.0.0",
            "vm": "win11",
            "secret": "deadbeef",
            "password": "pbkdf2$1000$00$00",
            "custom": {"keep": True},
            "auto": {"macos": ["1a86:8095"]},
        }
        self.config.write_text(json.dumps(original), encoding="utf-8")
        self.config.chmod(0o600)

        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1")
        self.assertTrue(out["ok"], out)
        data = json.loads(self.config.read_text(encoding="utf-8"))
        for key in ("port", "bind", "vm", "secret", "password", "custom"):
            self.assertEqual(data[key], original[key], key)
        self.assertEqual(data["auto"], {"macos": ["1a86:8095"], "win11": ["046d:c548"]})
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        # 原版已配置在 macos 上的自动规则在插件设备列表中可见
        macos_devs = {d["id"]: d for d in self.call("devices", "--vm", "macos")["devices"]}
        self.assertTrue(macos_devs["1a86:8095"]["auto"])

        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "0")
        self.assertTrue(out["ok"], out)
        data = json.loads(self.config.read_text(encoding="utf-8"))
        self.assertNotIn("win11", data["auto"])
        self.assertEqual(data["auto"], {"macos": ["1a86:8095"]})
        self.assertEqual(data["secret"], "deadbeef")
        self.assertEqual(data["custom"], {"keep": True})
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertTrue((self.config.parent / "config.json.lock").exists())

    def test_auto_starts_service_when_unit_available(self):
        (self.state / "unit_available").write_text("1")
        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1")
        self.assertTrue(out["ok"], out)
        self.assertIn("后台自动直通服务已启动", out["msg"])
        self.assertEqual(out["autoDaemon"]["active"], True)
        self.assertIn("enable --now usb-passthrough-cockpit-auto.service", (self.state / "systemctl.log").read_text())

    def test_auto_warns_when_service_unavailable(self):
        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1")
        self.assertTrue(out["ok"])
        self.assertIn("暂不生效", out["msg"])
        self.assertFalse(out["autoDaemon"]["available"])

    def test_auto_rejects_invalid(self):
        out = self.call("auto", "--vm", "win11", "--id", "zzzz:0001", "--on", "1")
        self.assertFalse(out["ok"])
        out = self.call("auto", "--vm", "ghost", "--id", "046d:c548", "--on", "1")
        self.assertFalse(out["ok"])
        self.assertEqual(out["msg"], "虚拟机不存在")
        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "maybe")
        self.assertFalse(out["ok"])
        self.assertFalse(self.config.exists())

    def test_service_start_command(self):
        out = self.call("service-start")
        self.assertFalse(out["ok"])
        self.assertIn("未安装", out["msg"])
        (self.state / "unit_available").write_text("1")
        out = self.call("service-start")
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["autoDaemon"]["active"], True)

    @unittest.skipIf(os.geteuid() == 0, "root 不受目录只读限制")
    def test_auto_reports_permission_error(self):
        ro_dir = self.tmp / "readonly"
        ro_dir.mkdir()
        ro_dir.chmod(0o555)
        env = dict(self.env)
        env["USB_PASSTHROUGH_CONFIG"] = str(ro_dir / "nested" / "config.json")
        out = self.call("auto", "--vm", "win11", "--id", "046d:c548", "--on", "1", env=env)
        self.assertFalse(out["ok"])
        self.assertIn("管理员访问", out["msg"])
        ro_dir.chmod(0o755)

    # ------------------------------------------------------------ fixed
    def test_fixed_enable_and_disable_preserves_xml(self):
        out = self.call("fixed", "--vm", "win11", "--id", "1a86:8095", "--on", "1")
        self.assertTrue(out["ok"], out)
        defined = (self.state / "last_defined.xml").read_text()
        self.assertIn("qemu:commandline", defined)
        # 重新序列化后的 XML 必须是合法 XML，且保留原有 PCI hostdev
        root = ET.fromstring(defined)
        self.assertIsNotNone(root.find("devices"))
        self.assertEqual(len(root.findall(".//hostdev[@type='pci']")), 1)
        usb = root.findall(".//hostdev[@type='usb']")
        self.assertEqual(len(usb), 2)
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertTrue(devs["1a86:8095"]["fixed"])
        self.assertTrue(devs["0a12:0001"]["fixed"])

        # 重复开启
        out = self.call("fixed", "--vm", "win11", "--id", "1a86:8095", "--on", "1")
        self.assertTrue(out["ok"])
        self.assertIn("已在固定清单", out["msg"])

        # 关闭只移除目标设备
        out = self.call("fixed", "--vm", "win11", "--id", "1a86:8095", "--on", "0")
        self.assertTrue(out["ok"], out)
        root = ET.fromstring((self.state / "inactive" / "win11.xml").read_text())
        usb = root.findall(".//hostdev[@type='usb']")
        self.assertEqual(len(usb), 1)
        devs = {d["id"]: d for d in self.call("devices", "--vm", "win11")["devices"]}
        self.assertFalse(devs["1a86:8095"]["fixed"])
        self.assertTrue(devs["0a12:0001"]["fixed"])

        # 关闭本来就不在清单里的设备
        out = self.call("fixed", "--vm", "win11", "--id", "1a86:8095", "--on", "0")
        self.assertTrue(out["ok"])
        self.assertIn("本来就不在固定清单", out["msg"])

    def test_fixed_hex_normalization(self):
        # 非活动的 XML 里写 0x46d（不补零），也应能匹配到 046d:c548
        path = self.state / "inactive" / "macos.xml"
        path.write_text(
            "<domain type='kvm'><name>macos</name><devices>"
            "<hostdev mode='subsystem' type='usb' managed='yes'><source>"
            "<vendor id=\"0x46d\"/><product id=\"0xc548\"/>"
            "</source></hostdev></devices></domain>"
        )
        out = self.call("fixed", "--vm", "macos", "--id", "046d:c548", "--on", "0")
        self.assertTrue(out["ok"], out)
        self.assertEqual((self.state / "inactive" / "macos.xml").read_text().count("hostdev"), 0)

    # ------------------------------------------------------------ auto daemon
    def test_auto_daemon_attaches_matching_running_vm_once(self):
        self.config.parent.mkdir(parents=True, exist_ok=True)
        self.config.write_text(json.dumps({"auto": {
            "win11": ["046d:c548"],
            "macos": ["1a86:8095"],  # 未运行，不应处理
        }}))
        env = dict(self.env)
        env["USB_PASSTHROUGH_INTERVAL"] = "0.05"
        log_path = self.tmp / "daemon.out"
        with open(log_path, "w", encoding="utf-8") as log_file:
            proc = subprocess.Popen(
                [sys.executable, str(HELPER), "auto-daemon"],
                stdout=log_file, stderr=subprocess.STDOUT, env=env,
            )
            try:
                deadline = time.time() + 10
                while time.time() < deadline:
                    live = (self.state / "live" / "win11.xml").read_text()
                    if "0xc548" in live:
                        break
                    time.sleep(0.05)
                else:
                    self.fail("守护进程未在超时时间内挂载设备")
                time.sleep(0.5)  # 再跑若干轮，确认不会重复挂载
            finally:
                proc.terminate()
                proc.wait(timeout=10)
        self.assertEqual(proc.returncode, 0)
        output = log_path.read_text()
        self.assertIn("[auto] win11 <- 046d:c548", output)
        self.assertEqual(output.count("[auto] win11 <- 046d:c548"), 1)
        self.assertIn("0xc548", (self.state / "live" / "win11.xml").read_text())
        self.assertNotIn("1a86", (self.state / "live" / "macos.xml").read_text())
        macos_attach = [line for line in self.virsh_log().splitlines()
                        if "attach-device macos" in line]
        self.assertEqual(macos_attach, [])


if __name__ == "__main__":
    unittest.main()
