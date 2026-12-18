"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const puppeteer = require("puppeteer-core");

const FIREFOX = process.env.FIREFOX_BIN || "/usr/bin/firefox";

const VERIFY = __dirname;
const SHOTS = path.join(VERIFY, "shots");
fs.mkdirSync(SHOTS, { recursive: true });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("harness server did not start")), 10000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    });
    child.stderr.on("data", (chunk) => process.stderr.write("[server] " + chunk));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("harness server exited early: " + code));
    });
  });
}

async function main() {
  const server = spawn("python3", [path.join(VERIFY, "harness_server.py")], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let info;
  let browser;
  const pageErrors = [];
  const consoleErrors = [];
  try {
    info = await waitForServer(server);
    const state = (name) => path.join(info.state, name);
    const shot = async (name, opts) => {
      const file = path.join(SHOTS, name);
      await page.screenshot(Object.assign({ path: file }, opts || {}));
      console.log("shot:", file);
    };

    browser = await puppeteer.launch({
      browser: "firefox",
      executablePath: FIREFOX,
      headless: true,
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1180, height: 860, deviceScaleFactor: 1 });
    page.on("pageerror", (err) => pageErrors.push(String(err && err.message ? err.message : err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    const rowState = (id) => page.evaluate((devId) => {
      const tr = Array.from(document.querySelectorAll("#device-rows tr"))
        .find((row) => (row.querySelector("code") || {}).textContent === devId);
      if (!tr) return null;
      const switches = Array.from(tr.querySelectorAll(".switch input"));
      const btn = tr.querySelector(".col-action button");
      return {
        attached: tr.classList.contains("is-attached"),
        tag: tr.querySelector(".tag").textContent,
        auto: switches[0].checked,
        autoDisabled: switches[0].disabled,
        fixed: switches[1].checked,
        fixedDisabled: switches[1].disabled,
        button: btn.textContent,
        buttonDisabled: btn.disabled,
        name: tr.querySelector(".device-name").textContent,
      };
    }, id);

    const rowAction = (id, action) => page.evaluate((devId, kind) => {
      const tr = Array.from(document.querySelectorAll("#device-rows tr"))
        .find((row) => (row.querySelector("code") || {}).textContent === devId);
      if (!tr) throw new Error("row not found: " + devId);
      if (kind === "hotplug") tr.querySelector(".col-action button").click();
      else if (kind === "auto") tr.querySelectorAll(".switch input")[0].click();
      else if (kind === "fixed") tr.querySelectorAll(".switch input")[1].click();
    }, id, action);

    const waitRowAttached = (id, expected) => page.waitForFunction((devId, want) => {
      const tr = Array.from(document.querySelectorAll("#device-rows tr"))
        .find((row) => (row.querySelector("code") || {}).textContent === devId);
      return Boolean(tr) && tr.classList.contains("is-attached") === want &&
        !tr.querySelector(".col-action button").disabled;
    }, { timeout: 8000 }, id, expected);

    const waitRowAttr = (id, attr, expected) => page.waitForFunction((devId, which, want) => {
      const tr = Array.from(document.querySelectorAll("#device-rows tr"))
        .find((row) => (row.querySelector("code") || {}).textContent === devId);
      if (!tr) return false;
      const inputs = tr.querySelectorAll(".switch input");
      const input = which === "auto" ? inputs[0] : inputs[1];
      return input.checked === want && !input.disabled;
    }, { timeout: 8000 }, id, attr, expected);

    const toastText = () => page.$eval("#message", (el) => el.hidden ? "" : el.textContent);

    // ---------------------------------------------------------- 1. initial render
    await page.goto(info.url, { waitUntil: "load" });
    await page.waitForSelector("#device-rows tr", { timeout: 8000 });
    await page.waitForFunction(() => document.querySelectorAll("#device-rows tr").length === 3);

    const firstSpawn = await page.evaluate(() => window.__spawnCalls[0]);
    assert.equal(firstSpawn.argv[0], path.resolve(VERIFY, "..", "..", "cockpit-usb-passthrough"));
    assert.equal(firstSpawn.argv[1], "vms");
    assert.equal(firstSpawn.options.superuser, "try");
    assert.equal(firstSpawn.options.err, "message");
    assert.ok(firstSpawn.options.environ.some((e) => e.startsWith("USB_PASSTHROUGH_CONFIG=")));

    const options = await page.$$eval("#vm-select option", (els) => els.map((e) => e.textContent));
    assert.deepEqual(options, ["macos（未运行）", "win11"]);
    assert.equal(await page.$eval("#vm-select", (el) => el.value), "win11");
    assert.equal(await page.$eval("#vm-state", (el) => el.textContent), "运行中");
    assert.equal(await page.$eval("#summary", (el) => el.textContent), "3 个设备，1 个已直通");
    assert.equal(await page.$eval("#vm-notice", (el) => el.hidden), true);
    assert.equal(await page.$eval("#service-banner", (el) => el.hidden), true);
    assert.equal(await page.$eval("#error-banner", (el) => el.hidden), true);
    assert.equal(await page.$eval("#loading", (el) => el.hidden), true);

    let st = await rowState("0a12:0001");
    assert.equal(st.attached, true);
    assert.equal(st.tag, "已直通");
    assert.equal(st.fixed, true);
    assert.equal(st.auto, false);
    assert.equal(st.button, "拔出");
    st = await rowState("046d:c548");
    assert.equal(st.attached, false);
    assert.equal(st.tag, "在主机上");
    assert.equal(st.fixed, false);
    assert.equal(st.button, "直通");
    assert.equal(st.buttonDisabled, false);
    await shot("01-default-light.png", { fullPage: true });

    // ---------------------------------------------------------- 2. attach / detach
    await rowAction("046d:c548", "hotplug");
    await waitRowAttached("046d:c548", true);
    st = await rowState("046d:c548");
    assert.equal(st.tag, "已直通");
    assert.equal(st.button, "拔出");
    assert.match(await toastText(), /046d:c548：已直通/);
    assert.match(fs.readFileSync(state("virsh.log"), "utf-8"), /attach-device win11/);
    await shot("02-attached.png", { fullPage: true });

    await rowAction("046d:c548", "hotplug");
    await waitRowAttached("046d:c548", false);
    assert.equal((await rowState("046d:c548")).tag, "在主机上");
    assert.match(fs.readFileSync(state("virsh.log"), "utf-8"), /detach-device win11/);

    // ---------------------------------------------------------- 3. auto toggle
    await rowAction("046d:c548", "auto");
    await waitRowAttr("046d:c548", "auto", true);
    assert.match(await toastText(), /自动直通已开启/);
    const cfgAfterAuto = JSON.parse(fs.readFileSync(info.config, "utf-8"));
    assert.deepEqual(cfgAfterAuto.auto.win11, ["046d:c548"]);
    assert.equal(await page.$eval("#summary", (el) => el.textContent), "3 个设备，1 个已直通，1 条自动规则");
    await shot("03-auto-on.png", { fullPage: true });

    // ---------------------------------------------------------- 4. fixed toggle with confirmation
    await rowAction("1a86:8095", "fixed");
    await page.waitForSelector("#fixed-dialog[open]", { timeout: 3000 });
    const dialogText = await page.$eval("#fixed-dialog-text", (el) => el.textContent);
    assert.match(dialogText, /1a86:8095/);
    assert.match(dialogText, /win11/);
    await shot("04-fixed-dialog.png");
    await page.click('#fixed-dialog button[value="cancel"]');
    await page.waitForFunction(() => !document.getElementById("fixed-dialog").open);
    assert.equal((await rowState("1a86:8095")).fixed, false);
    assert.ok(!fs.readFileSync(state("inactive") + "/win11.xml", "utf-8").includes("0x1a86"));

    await rowAction("1a86:8095", "fixed");
    await page.waitForSelector("#fixed-dialog[open]", { timeout: 3000 });
    await page.click('#fixed-dialog button[value="confirm"]');
    await page.waitForFunction(() => !document.getElementById("fixed-dialog").open);
    await waitRowAttr("1a86:8095", "fixed", true);
    assert.ok(fs.readFileSync(state("inactive") + "/win11.xml", "utf-8").includes("0x1a86"));
    const defined = fs.readFileSync(state("last_defined.xml"), "utf-8");
    assert.ok(defined.includes("qemu:commandline"));
    assert.ok(defined.includes("0x0a12"));
    assert.match(await toastText(), /1a86:8095/);
    await shot("05-fixed-enabled.png", { fullPage: true });

    // ---------------------------------------------------------- 5. stopped VM
    await page.select("#vm-select", "macos");
    await page.waitForFunction(() => !document.getElementById("vm-notice").hidden, { timeout: 8000 });
    await page.waitForFunction(() => {
      const tr = Array.from(document.querySelectorAll("#device-rows tr"))
        .find((row) => (row.querySelector("code") || {}).textContent === "046d:c548");
      return tr && tr.querySelector(".col-action button").disabled;
    }, { timeout: 8000 });
    assert.equal(await page.$eval("#vm-state", (el) => el.textContent), "未运行");
    assert.equal(await page.evaluate(() => localStorage.getItem("usb-passthrough:selected-vm")), "macos");
    st = await rowState("046d:c548");
    assert.equal(st.buttonDisabled, true);
    assert.equal(st.autoDisabled, false);
    assert.equal(st.fixedDisabled, false);
    await shot("06-stopped-vm.png", { fullPage: true });

    // ---------------------------------------------------------- 6. service banner + start service
    fs.rmSync(state("unit_active"), { force: true });
    await page.click("#refresh-btn");
    await page.waitForFunction(() => !document.getElementById("service-banner").hidden, { timeout: 8000 });
    assert.match(await page.$eval("#service-text", (el) => el.textContent), /未运行/);
    await shot("07-service-banner.png", { fullPage: true });
    await page.click("#service-btn");
    await page.waitForFunction(() => document.getElementById("service-banner").hidden, { timeout: 8000 });
    assert.ok(fs.existsSync(state("unit_active")));
    assert.match(await toastText(), /已启动/);

    // ---------------------------------------------------------- 7. error banner + retry
    fs.writeFileSync(state("fail_list"), "1");
    await page.click("#refresh-btn");
    await page.waitForFunction(() => !document.getElementById("error-banner").hidden, { timeout: 8000 });
    const errText = await page.$eval("#error-text", (el) => el.textContent);
    assert.match(errText, /Permission denied/);
    await shot("08-error-banner.png", { fullPage: true });
    fs.rmSync(state("fail_list"), { force: true });
    await page.click("#retry-btn");
    await page.waitForFunction(() => document.getElementById("error-banner").hidden, { timeout: 8000 });

    // ---------------------------------------------------------- 8. XSS safety
    fs.appendFileSync(
      state("lsusb.txt"),
      'Bus 004 Device 009: ID 1234:5678 <img src=x onerror="window.__xss=1">\n'
    );
    await page.click("#refresh-btn");
    await page.waitForFunction(() => document.querySelectorAll("#device-rows tr").length === 4, { timeout: 8000 });
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.$$eval("#device-rows img", (els) => els.length), 0);
    assert.equal((await rowState("1234:5678")).name, '<img src=x onerror="window.__xss=1">');

    // ---------------------------------------------------------- 9. back to running VM + dark theme
    await page.select("#vm-select", "win11");
    await page.waitForFunction(() => {
      const loading = document.getElementById("devices-loading");
      const rows = document.querySelectorAll("#device-rows tr");
      return loading.hidden && rows.length === 4 && !document.getElementById("device-section").hidden;
    }, { timeout: 8000 });
    let darkEmulated = false;
    try {
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      await page.waitForFunction(() => document.documentElement.classList.contains("theme-dark"), { timeout: 3000 });
      darkEmulated = true;
    } catch (err) {
      console.log("emulateMediaFeatures dark not supported/failed:", err.message);
    }
    if (!darkEmulated) {
      await page.evaluate(() => {
        document.documentElement.classList.remove("theme-light");
        document.documentElement.classList.add("theme-dark");
      });
    }
    await shot("09-dark.png", { fullPage: true });

    // ---------------------------------------------------------- 10. mobile viewport
    await page.setViewport({ width: 420, height: 860, deviceScaleFactor: 2 });
    try {
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
      await page.waitForFunction(() => document.documentElement.classList.contains("theme-light"), { timeout: 3000 });
    } catch (err) {
      await page.evaluate(() => {
        document.documentElement.classList.remove("theme-dark");
        document.documentElement.classList.add("theme-light");
      });
    }
    await shot("10-mobile.png", { fullPage: true });

    // ---------------------------------------------------------- 11. iframe parent theme sync (Cockpit shell style)
    const shellPage = await browser.newPage();
    const shellErrors = [];
    shellPage.on("pageerror", (err) => shellErrors.push(String(err)));
    await shellPage.goto(`http://127.0.0.1:${info.port}/parent.html`, { waitUntil: "load" });
    let frame = null;
    for (let i = 0; i < 80 && !frame; i++) {
      frame = shellPage.frames().find((f) => f.url().includes("/usb-passthrough/index.html")) || null;
      if (!frame) await sleep(50);
    }
    assert.ok(frame, "iframe not found");
    await frame.waitForSelector("#device-rows tr", { timeout: 8000 });
    let frameClass = await frame.evaluate(() => document.documentElement.className);
    assert.ok(frameClass.includes("theme-dark"), "iframe should follow parent dark theme, got: " + frameClass);
    await shellPage.evaluate(() => document.documentElement.classList.remove("pf-v6-theme-dark"));
    await frame.waitForFunction(() => document.documentElement.classList.contains("theme-light"), { timeout: 3000 });
    await shellPage.evaluate(() => document.documentElement.classList.add("pf-v6-theme-dark"));
    await frame.waitForFunction(() => document.documentElement.classList.contains("theme-dark"), { timeout: 3000 });
    assert.deepEqual(shellErrors, [], "shell page errors: " + shellErrors.join("\n"));
    await shellPage.close();

    assert.deepEqual(pageErrors, [], "page errors: " + pageErrors.join("\n"));
    assert.deepEqual(consoleErrors, [], "console errors: " + consoleErrors.join("\n"));
    console.log("\nUI test passed. Spawn calls:", await page.evaluate(() => window.__spawnCalls.length));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill("SIGTERM");
    await sleep(150);
    if (info && info.work) fs.rmSync(info.work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("UI TEST FAILED:", err && err.stack ? err.stack : err);
  process.exit(1);
});
