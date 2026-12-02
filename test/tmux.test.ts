import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { TmuxStatus, targetFromEnvironment, FORMAT_TOKEN, LEASE_SECONDS, HEARTBEAT_MS } from "../src/tmux.ts";

const exec = promisify(execFile);

async function fixture(t: TestContext) {
  const directory = await mkdtemp("/tmp/opencode/oc tmux test-");
  const socket = `${directory}/tmux.sock`;
  const tmux = async (...args: string[]) =>
    (await exec("tmux", ["-S", socket, ...args])).stdout.replace(/\r?\n$/, "");
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  const pane = await tmux("-f", "/dev/null", "new-session", "-d", "-s", "plugin-test",
    "-n", "Agents", "-P", "-F", "#{pane_id}", "sleep 300");
  return {
    tmux, socket, pane, directory,
    label: (id = pane) => tmux("display-message", "-p", "-t", id, "#{T:window-status-format}"),
  };
}

test("only a valid tmux environment enables the bridge", () => {
  assert.equal(targetFromEnvironment({}), undefined);
  assert.equal(targetFromEnvironment({ TMUX: "/tmp/socket,123,0" }), undefined);
  assert.equal(targetFromEnvironment({ TMUX: "invalid", TMUX_PANE: "%3" }), undefined);
  assert.equal(targetFromEnvironment({ TMUX: "/tmp/s,1,0", TMUX_PANE: "%3; kill-server" }), undefined);
  assert.deepEqual(targetFromEnvironment({ TMUX: "/tmp/socket,with,commas,123,0", TMUX_PANE: "%3" }), {
    socket: "/tmp/socket,with,commas", pane: "%3",
  });
});

test("unseen completions stay unread until a client views the window, then rearm for the next run", async (t) => {
  const f = await fixture(t);
  const other = await f.tmux("new-window", "-n", "Other", "-P", "-F", "#{pane_id}", "sleep 300");
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  t.after(() => bridge.close().catch(() => {}));
  await bridge.publish("working");
  await bridge.publish("done");
  assert.match(await f.label(), /^●0:Agents/u);
  await bridge.publish("done");
  assert.match(await f.label(), /^●0:Agents/u, "Heartbeats do not acknowledge completions");
  await f.tmux("select-window", "-t", f.pane);
  assert.match(await f.label(), /^●0:Agents/u, "A detached session is not a viewer");
  await f.tmux("select-window", "-t", other);

  const socket = "'" + f.socket.replaceAll("'", "'\\''") + "'";
  const client = spawn("script", ["-q", "-c", `tmux -S ${socket} attach-session -t plugin-test`, "/dev/null"], {
    env: { ...process.env, TMUX: "", TERM: "xterm-256color" },
  });
  client.stdout.resume();
  client.stderr.resume();
  t.after(() => { client.kill("SIGTERM"); });
  await once(client, "spawn");
  for (let i = 0; i < 50; i++) {
    if (await f.tmux("list-clients", "-F", "#{client_name}")) break;
    await delay(20);
  }
  assert.ok(await f.tmux("list-clients", "-F", "#{client_name}"));
  assert.match(await f.label(), /^●0:Agents/u);
  await f.tmux("select-window", "-t", f.pane);
  assert.match(await f.label(), /^✓0:Agents/u, "Selection acknowledges immediately, without a heartbeat");
  await bridge.publish("done");
  await f.tmux("select-window", "-t", other);
  assert.match(await f.label(), /^✓0:Agents/u, "Leaving the window does not rearm the dot");
  await bridge.publish("working");
  await bridge.publish("done");
  assert.match(await f.label(), /^●0:Agents/u, "A later completion is unread again");
  await f.tmux("select-window", "-t", f.pane);
  await bridge.publish("working");
  await bridge.publish("done");
  assert.match(await f.label(), /^✓0:Agents/u, "Completion while viewed is already seen");
  await f.tmux("select-window", "-t", other);
  assert.match(await f.label(), /^✓0:Agents/u);

  const second = await f.tmux("split-window", "-d", "-t", f.pane, "-P", "-F", "#{pane_id}", "sleep 300");
  const secondBridge = await TmuxStatus.connect({ socket: f.socket, pane: second });
  t.after(() => secondBridge.close().catch(() => {}));
  await bridge.publish("working");
  await bridge.publish("done");
  await secondBridge.publish("done");
  await f.tmux("select-window", "-t", f.pane);
  assert.match(await f.label(), /^✓0:Agents/u, "Selection acknowledges all completed split panes");
  await f.tmux("select-window", "-t", other);
  await bridge.publish("working");
  await bridge.publish("done");
  await f.tmux("new-session", "-d", "-s", "other-session", "sleep 300");
  const clientName = await f.tmux("list-clients", "-F", "#{client_name}");
  await f.tmux("switch-client", "-c", clientName, "-t", "other-session");
  await f.tmux("select-window", "-t", f.pane);
  assert.match(await f.label(), /^●0:Agents/u, "The client is viewing another session");
  await f.tmux("switch-client", "-c", clientName, "-t", "plugin-test");
  assert.match(await f.label(), /^✓0:Agents/u, "Switching back to the session acknowledges it");
});

test("unread completions follow panes and do not hide higher-priority states", async (t) => {
  const f = await fixture(t);
  const second = await f.tmux("split-window", "-d", "-t", f.pane, "-P", "-F", "#{pane_id}", "sleep 300");
  const first = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  const next = await TmuxStatus.connect({ socket: f.socket, pane: second });
  t.after(() => Promise.all([first.close(), next.close()]).catch(() => {}));
  await first.publish("done");
  assert.match(await f.label(), /^●0:Agents/u);
  for (const [status, icon] of [["error", "✗"], ["attention", "!"]] as const) {
    await next.publish(status);
    assert.ok((await f.label()).startsWith(icon));
  }
  await next.publish("working");
  assert.match(await f.label(), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  const destination = await f.tmux("new-window", "-d", "-n", "Moved", "-P", "-F", "#{pane_id}", "sleep 300");
  await f.tmux("join-pane", "-d", "-s", f.pane, "-t", destination);
  assert.match(await f.label(destination), /^●1:Moved/u);
  await first.close();
  assert.doesNotMatch(await f.label(destination), /[●✓]/u);
});

test("formats preserve names/styles, install once, and stay blank in unrelated windows", async (t) => {
  const f = await fixture(t);
  const base = "#[fg=blue]#I:#W#{window_flags}";
  await f.tmux("set-option", "-gw", "window-status-format", base);
  await f.tmux("set-option", "-w", "-t", f.pane, "window-status-current-format", "LOCAL #W");
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  assert.equal(await f.label(), "#[fg=blue]0:Agents*");
  await bridge.publish("done");
  assert.equal(await f.label(), "●#[fg=blue]0:Agents*");
  assert.equal(await f.tmux("display-message", "-p", "-t", f.pane,
    "#{T:window-status-current-format}"), "●LOCAL Agents");
  await bridge.publish("working");
  assert.match(await f.label(), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]#\[fg=blue\]0:Agents\*$/u);
  assert.equal(await f.tmux("show-options", "-gwqv", "window-status-format"), FORMAT_TOKEN + base);
  const other = await f.tmux("new-window", "-d", "-n", "Unrelated", "-P", "-F", "#{pane_id}", "sleep 300");
  assert.equal(await f.label(other), "#[fg=blue]1:Unrelated");
  await bridge.close();
  assert.equal(await f.label(), "#[fg=blue]0:Agents*");
});

test("empty format reads cannot erase existing global or local labels", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  const formats = [
    { scope: ["-gw"], option: "window-status-format", base: "#[fg=blue]#I:#W#{window_flags}" },
    { scope: ["-gw"], option: "window-status-current-format", base: "  ACTIVE #I:#W  " },
    { scope: ["-w", "-t", f.pane], option: "window-status-format", base: "LOCAL #I:#W" },
    { scope: ["-w", "-t", f.pane], option: "window-status-current-format", base: "#[bold]LOCAL ACTIVE #W" },
  ];
  for (const { scope, option, base } of formats) {
    await f.tmux("set-option", ...scope, option, base);
  }

  // Simulate a successful subprocess losing stdout, without changing tmux's options.
  const realTmux = (await exec("sh", ["-c", "command -v tmux"])).stdout.trim();
  await writeFile(`${f.directory}/tmux`, `#!/bin/sh
case "$*" in
  *show-options*window-status*format*) exit 0 ;;
esac
exec '${realTmux.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o755 });
  const path = process.env.PATH;
  try {
    process.env.PATH = `${f.directory}:${path}`;
    t.mock.timers.tick(HEARTBEAT_MS);
    await bridge.publish("done");
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  for (const { scope, option, base } of formats) {
    assert.equal(await f.tmux("show-options", ...scope, "-qv", option), base);
  }
  assert.equal(await f.label(), "LOCAL 0:Agents");

  t.mock.timers.tick(HEARTBEAT_MS);
  await bridge.publish("done");
  for (const { scope, option, base } of formats) {
    assert.equal(await f.tmux("show-options", ...scope, "-qv", option), FORMAT_TOKEN + base);
  }
  assert.equal(await f.label(), "●LOCAL 0:Agents");
  await bridge.close();
});

test("intentionally empty global and local formats stay empty", async (t) => {
  const f = await fixture(t);
  for (const scope of [["-gw"], ["-w", "-t", f.pane]]) {
    for (const option of ["window-status-format", "window-status-current-format"]) {
      await f.tmux("set-option", ...scope, option, "");
    }
  }
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await bridge.publish("done");
  for (const scope of [["-gw"], ["-w", "-t", f.pane]]) {
    for (const option of ["window-status-format", "window-status-current-format"]) {
      assert.equal(await f.tmux("show-options", ...scope, "-qv", option), "");
    }
  }
  await bridge.close();
});

test("every pane contributes and indicators automatically follow pane moves", async (t) => {
  const f = await fixture(t);
  const second = await f.tmux("split-window", "-d", "-t", f.pane, "-P", "-F", "#{pane_id}", "sleep 300");
  const firstBridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  const secondBridge = await TmuxStatus.connect({ socket: f.socket, pane: second });
  await firstBridge.publish("done");
  await secondBridge.publish("working");
  assert.match(await f.label(), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]0:Agents/u);
  await secondBridge.publish("attention");
  assert.match(await f.label(), /^!0:Agents/u);
  const destination = await f.tmux("new-window", "-d", "-n", "Moved", "-P", "-F", "#{pane_id}", "sleep 300");
  await f.tmux("join-pane", "-d", "-s", second, "-t", destination);
  assert.match(await f.label(), /^●0:Agents/u);
  assert.match(await f.label(destination), /^!1:Moved/u);
  await f.tmux("rename-window", "-t", destination, "Renamed");
  assert.match(await f.label(destination), /^!1:Renamed/u);
  await secondBridge.close();
  assert.doesNotMatch(await f.label(destination), /[!●✓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  await firstBridge.close();
});

test("expired heartbeats cannot leave a false busy or finished indicator", async (t) => {
  const f = await fixture(t);
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  for (const status of ["working", "done", "error", "attention"] as const) {
    await bridge.publish(status);
    await f.tmux("set-option", "-p", "-t", f.pane, "@opencode_tmux_heartbeat",
      String(Math.floor(Date.now() / 1000) - LEASE_SECONDS - 1));
    assert.doesNotMatch(await f.label(), /[!●✓✗⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  }
  await bridge.close();
});

test("old plugin cleanup cannot erase a replacement plugin's status", async (t) => {
  const f = await fixture(t);
  const old = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  const replacement = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await replacement.publish("error");
  await old.close();
  assert.match(await f.label(), /^✗0:Agents/u);
  await replacement.close();
});

test("intentional spacing in existing formats is preserved", async (t) => {
  const f = await fixture(t);
  const base = "  #W  ";
  await f.tmux("set-option", "-gw", "window-status-format", base);
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await bridge.publish("done");
  assert.equal(await f.label(), "●  Agents  ");
  await bridge.close();
  assert.equal(await f.label(), "  Agents  ");
});

test("existing trailing indicators migrate to a single compact prefix", async (t) => {
  const f = await fixture(t);
  const token = "#{T:@opencode_tmux_badge}";
  await f.tmux("set-option", "-gw", "window-status-format", "#I:#W" + token);
  await f.tmux("set-option", "-w", "-t", f.pane, "window-status-current-format", "#I:#W" + token);
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await bridge.publish("done");
  await bridge.publish("done");
  assert.equal(await f.label(), "●0:Agents");
  assert.equal(await f.tmux("display-message", "-p", "-t", f.pane,
    "#{T:window-status-current-format}"), "●0:Agents");
  assert.equal(await f.tmux("show-options", "-gwqv", "window-status-format"), token + "#I:#W");
  await bridge.close();
});

test("uninstall removes only plugin-owned formatting and pane options", async (t) => {
  const f = await fixture(t);
  const base = "#[fg=blue]  #W  ";
  const local = "LOCAL #I:#W";
  await f.tmux("set-option", "-gw", "window-status-format", base);
  await f.tmux("set-option", "-w", "-t", f.pane, "window-status-current-format", local);
  await f.tmux("set-option", "-p", "-t", f.pane, "@user_setting", "keep me");
  await f.tmux("set-hook", "-g", "session-window-changed[42]", "set-option -g @user_hook kept");
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await bridge.publish("done");
  await bridge.close();
  const target = { socket: f.socket, pane: f.pane };
  await TmuxStatus.uninstall(target);
  await TmuxStatus.uninstall(target);
  assert.equal(await f.tmux("show-options", "-gwqv", "window-status-format"), base);
  assert.equal(await f.tmux("show-options", "-wqv", "-t", f.pane, "window-status-current-format"), local);
  assert.equal(await f.tmux("show-options", "-pqv", "-t", f.pane, "@user_setting"), "keep me");
  assert.equal(await f.tmux("show-options", "-gqv", "@opencode_tmux_badge"), "");
  assert.equal(await f.tmux("show-options", "-gqv", "@opencode_tmux_spinner"), "");
  assert.equal(await f.tmux("show-options", "-pqv", "-t", f.pane, "@opencode_tmux_unread"), "");
  const hooks = await f.tmux("show-hooks", "-g");
  assert.match(hooks, /session-window-changed\[42\].*@user_hook kept/u);
  assert.doesNotMatch(hooks, /@opencode_tmux_unread/u);
});

test("working frames advance every 200ms independently of tmux's seconds clock", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  const frames = new Set<string>();
  for (let i = 0; i < 5; i++) {
    await bridge.publish("working");
    const frame = await f.tmux("show-options", "-gqv", "@opencode_tmux_spinner");
    assert.match(frame, /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]$/u);
    frames.add(frame);
    t.mock.timers.tick(200);
  }
  assert.equal(frames.size, 5);
  await bridge.close();
});

test("theme reloads are still repaired on the one-second maintenance tick", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  await f.tmux("set-option", "-gw", "window-status-format", "EDIT #I:#W");
  t.mock.timers.tick(1000);
  await bridge.publish("working");
  assert.equal(await f.tmux("show-options", "-gwqv", "window-status-format"), FORMAT_TOKEN + "EDIT #I:#W");
  await bridge.close();
});

test("an attached terminal actually redraws sub-second spinner frames", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  const socket = "'" + f.socket.replaceAll("'", "'\\''") + "'";
  const client = spawn("script", ["-q", "-c", `tmux -S ${socket} attach-session -t plugin-test`, "/dev/null"], {
    env: { ...process.env, TMUX: "", TERM: "xterm-256color" },
  });
  t.after(() => { client.kill("SIGTERM"); });
  let output = "";
  client.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  client.stderr.setEncoding("utf8").on("data", (text: string) => { output += text; });
  await once(client, "spawn");
  for (let i = 0; i < 50; i++) {
    if (await f.tmux("list-clients", "-F", "#{client_name}")) break;
    await delay(20);
  }
  assert.ok(await f.tmux("list-clients", "-F", "#{client_name}"), "The isolated terminal attached");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bridge = await TmuxStatus.connect({ socket: f.socket, pane: f.pane });
  for (let i = 0; i < 8; i++) {
    await bridge.publish("working");
    await delay(50);
    t.mock.timers.tick(200);
  }
  const frames = new Set(output.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu));
  assert.ok(frames.size >= 4, `Expected visible animation; received ${frames.size} frames`);
  await bridge.close();
});
