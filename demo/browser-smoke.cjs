const assert = require("node:assert/strict");
const { chromium } = require("playwright");

async function main() {
  const url = new URL(process.argv[2] ?? "http://127.0.0.1:8000/");
  const browser = await chromium.launch({
    executablePath: process.env.CONSOLED_CHROMIUM || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 1120, height: 850 } });
  const unexpected = [];
  const bootLog = [];
  const requested = [];
  page.on("request", request => {
    const resource = new URL(request.url());
    if (resource.protocol === "blob:") return;
    requested.push(resource.pathname);
    if (resource.origin !== url.origin || !resource.pathname.startsWith(url.pathname)) {
      unexpected.push(request.url());
    }
  });
  page.on("console", message => {
    if (!message.text().startsWith("[guest boot]")) return;
    bootLog.push(message.text());
    if (bootLog.length > 80) bootLog.shift();
  });
  page.on("websocket", socket => unexpected.push(socket.url()));
  page.on("pageerror", error => unexpected.push(error.message));
  page.setDefaultTimeout(30000);

  const rows = ".xterm-rows";
  const demo = page.frameLocator('iframe[title="consoled demo terminal"]');
  const screen = demo.locator(rows);
  const controls = demo.getByRole("region", { name: "Demo controls" });
  let frame;
  const prompt = /demo@consoled:[^$]*\$/;
  async function see(text, timeout = 30000) {
    await frame.waitForFunction(({ rows, pattern }) =>
      new RegExp(pattern).test(document.querySelector(rows)?.innerText ?? ""),
    { rows, pattern: text.source }, { timeout });
  }
  async function type(line) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  async function login() {
    await see(/consoled login:/, 175000);
    await type("demo");
    await see(/Password:/);
    await type("demo");
    await see(prompt);
  }
  async function measure(tag) {
    await type(`printf '${tag}%s_END\\n' "$(stty size)"`);
    const dimensions = new RegExp(`${tag}(\\d+ \\d+)_END`);
    await see(dimensions);
    return (await screen.innerText()).match(dimensions)[1];
  }

  try {
    await page.goto(url.href);
    const start = demo.getByRole("button", { name: "Start demo" });
    await start.waitFor();
    assert(!requested.some(path => path.includes("/vm/")), "VM assets should load on demand");
    frame = page.frame({ url: new URL("demo/?embed", url).href });
    assert(frame, "the demo should load inside the introduction page");
    await start.click();
    await login();
    assert.equal(page.url(), url.href);
    assert.equal(await controls.count(), 0, "controls should be hidden during the session");
    await type("uname -a; id; tty");
    await see(/Linux consoled.*x86_64 GNU\/Linux/);
    await see(/uid=1000\(demo\)/);
    await see(/\/dev\/pts\/\d+/);

    await type(`ps -C consoled -o pid=,args= | while read -r pid args; do case "$args" in *'--internal-role local-child'*) awk '$1=="Seccomp:" && $2==2 {print "FILTER_" $2 "_ACTIVE"}' /proc/"$pid"/status;; esac; done`);
    await see(/FILTER_2_ACTIVE/);

    const before = await measure("BEFORE_");
    await page.setViewportSize({ width: 740, height: 680 });
    const after = await measure("AFTER_");
    assert.notEqual(before, after, "guest PTY did not resize");

    await type("sleep 100");
    await see(/sleep 100/);
    await page.keyboard.press("Control+c");
    await type("printf 'CTRL_EXIT_%s_END\\n' \"$?\"");
    await see(/CTRL_EXIT_130_END/);

    await type("top");
    await see(/Tasks:/);
    await page.keyboard.press("q");
    await see(prompt);
    await type("tmux new-session -d -s consoled-test && tmux kill-session -t consoled-test && printf 'TMUX_%s_END\\n' OK");
    await see(/TMUX_OK_END/);

    await type("touch ~/consoled-test");
    await type("exit");
    await demo.getByRole("button", { name: "Reconnect" }).click();
    await login();
    await type("test -f ~/consoled-test && printf 'STATE_%s_END\\n' KEPT");
    await see(/STATE_KEPT_END/);

    await page.keyboard.press("Control+Alt+Shift+d");
    await demo.getByRole("button", { name: "Close controls" }).click();
    assert.equal(await controls.count(), 0, "closing controls should return to the full terminal");
    await page.keyboard.press("Control+Alt+Shift+d");
    await demo.getByRole("button", { name: "Reset VM" }).click();
    await login();
    await type("test ! -e ~/consoled-test && printf 'RESET_%s_END\\n' CLEAN");
    await see(/RESET_CLEAN_END/);
    assert.deepEqual(unexpected, []);
    console.log(`Browser smoke passed. PTY resized from ${before} to ${after}; requests stayed local.`);
  } catch (error) {
    if (frame) console.error(await demo.locator("#status").allTextContents(), await screen.allTextContents());
    console.error("Unexpected requests or JS errors", unexpected);
    console.error(bootLog.join("\n"));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
