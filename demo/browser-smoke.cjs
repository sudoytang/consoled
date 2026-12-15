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
  const screen = page.locator(rows);
  const controls = page.getByRole("group", { name: "Demo controls" });
  // Reconnect may leave prompts from the previous session on screen.
  const prompt = /demo@consoled:[^$\r\n]*\$\s*$/;
  async function see(text, timeout = 30000) {
    await page.waitForFunction(({ rows, pattern }) =>
      new RegExp(pattern).test(document.querySelector(rows)?.innerText ?? ""),
    { rows, pattern: text.source }, { timeout });
  }
  async function type(line) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  async function login() {
    await see(/consoled login:\s*$/, 175000);
    await type("demo");
    await see(/Password:\s*$/);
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
    const start = controls.getByRole("button", { name: "Start demo" });
    await start.waitFor();
    assert(!requested.some(path => path.includes("/vm/")), "VM assets should load on demand");
    assert.equal(await page.locator("iframe").count(), 0);
    assert.equal((await page.request.get(new URL("demo/", url).href)).status(), 404);
    assert.match(await controls.innerText(), /Login demo \/ demo/);
    const terminal = page.getByRole("region", { name: "Linux terminal" });
    const radius = await terminal.evaluate(element => getComputedStyle(element).borderRadius);
    assert.equal(radius, "0px", "the terminal should have square corners");
    await start.click();
    await login();
    assert.equal(page.url(), url.href);
    assert(await controls.isVisible(), "controls should stay visible during the session");
    assert.doesNotMatch(await screen.innerText(), /Demo login:/);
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
    await controls.getByRole("button", { name: "Reconnect" }).click();
    await login();
    await type("test -f ~/consoled-test && printf 'STATE_%s_END\\n' KEPT");
    await see(/STATE_KEPT_END/);

    await controls.getByRole("button", { name: "Reset VM" }).click();
    await login();
    await type("test ! -e ~/consoled-test && printf 'RESET_%s_END\\n' CLEAN");
    await see(/RESET_CLEAN_END/);
    assert.deepEqual(unexpected, []);
    console.log(`Browser smoke passed. PTY resized from ${before} to ${after}; requests stayed local.`);
  } catch (error) {
    console.error(await page.locator("#status").allTextContents(), await screen.allTextContents());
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
