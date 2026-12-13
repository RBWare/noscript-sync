// NoScript Sync settings page. SPDX-License-Identifier: GPL-3.0-or-later
"use strict";
var debug = () => {}; // Messages.js expects a debug() function
{
  const $ = id => document.getElementById(id);
  const fields = ["repo", "branch", "path", "device"];

  function show(text, isError = false) {
    $("status").textContent = text;
    $("status").className = isError ? "error" : "";
  }

  function describe(s) {
    const lines = [];
    lines.push(s.config.enabled ? "Sync is enabled." : "Sync is disabled.");
    lines.push(s.config.hasKey ? "Encryption key: set." : s.config.passphrasePending ? "Encryption key: passphrase not yet verified." : "Encryption key: missing (enter the sync passphrase).");
    lines.push(`Pending local changes: ${s.pending}`);
    if (s.status.lastSync) lines.push(`Last successful check: ${new Date(s.status.lastSync).toLocaleString()}`);
    if (s.status.lastResult) {
      try {
        const r = JSON.parse(s.status.lastResult);
        lines.push(`Last result: ${r.sites} synced sites; uploaded: ${r.uploaded ? "yes" : "no"}; applied remote changes: ${r.applied ? "yes" : "no"}`);
      } catch (e) {}
    }
    if (s.status.lastError) lines.push(`Last error: ${s.status.lastError}`);
    return lines.join("\n");
  }

  async function refresh() {
    const s = await Messages.send("nsSync.status");
    $("enabled").checked = !!s.config.enabled;
    for (const f of fields) $(f).value = s.config[f] || "";
    $("token").placeholder = s.config.hasToken ? "(saved — leave blank to keep)" : "github_pat_…";
    $("passphrase").placeholder = s.config.hasKey ? "(key saved — leave blank to keep)"
      : s.config.passphrasePending ? "(entered — will be checked at the next sync)" : "";
    show(describe(s), !!s.status.lastError);
    return s;
  }

  async function save() {
    const config = { enabled: $("enabled").checked, token: $("token").value.trim(), passphrase: $("passphrase").value };
    for (const f of fields) config[f] = $(f).value;
    const s = await Messages.send("nsSync.saveConfig", { config });
    $("token").value = "";
    $("passphrase").value = "";
    return s;
  }

  async function run(action, busyText) {
    $("save").disabled = $("sync").disabled = true;
    show(busyText);
    try {
      await action();
      await refresh();
    } catch (e) {
      show(`Error: ${e.message || e}`, true);
    } finally {
      $("save").disabled = $("sync").disabled = false;
    }
  }

  $("save").addEventListener("click", () => run(save, "Saving…"));
  $("sync").addEventListener("click", () => run(async () => {
    await save();
    const r = await Messages.send("nsSync.now");
    if (r && r.skipped) throw new Error("Sync is not fully configured (enable it and fill in repository, token, passphrase and device name).");
  }, "Syncing…"));

  refresh().catch(e => show(`Error: ${e.message || e}`, true));
}
