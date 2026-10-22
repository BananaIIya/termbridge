[中文](zh-CN/UNINSTALL.md)

# Uninstalling

```sh
termbridge uninstall
# or, from the checkout
node dist/apps/cli/main.js uninstall
```

`uninstall` first makes sure no managed terminal is left without a way to
manage it. It starts the daemon if it is stopped (which reconnects any workers
left running), asks it to shut down and end every worker, and waits up to 30
seconds until the workers, their shells and the daemon have all exited.

Then it:

- unloads the LaunchAgent and removes its plist
  (`~/Library/LaunchAgents/io.termbridge.daemon.plist`);
- removes the launchers in `<state>/bin/` and the binaries in `<state>/libexec/`;
- removes TermBridge's own `[mcp_servers.termbridge]` section and skill from
  the Codex configuration (`~/.codex/`), and from the Grok configuration
  (`~/.grok/`) if install wrote one. Other MCP servers and settings stay;
- puts back the plugin files in the checkout and the other files `install`
  recorded in `install-manifest.json`;
- removes the Time Machine exclusion on `state/workers/` (and any on `state/`)
  and the Spotlight marker in the log tree.

A file you edited after installing is kept as it is, and listed under
`retainedModifiedFiles` in the output. If that file is a Codex or Grok
`config.toml`, the launchers are kept too, because the edited configuration may
still point at them.

If uninstall cannot confirm that the workers and the daemon have exited, it
stops with an error and changes nothing: configuration and state stay, and no
purge happens. `uninstall --force` continues anyway. Workers that were still
running then keep their shells until no daemon has connected to them for 24
hours (`TERMBRIDGE_WORKER_ORPHAN_MS`), after which they end on their own. To
end them sooner, `pkill -f termbridge-worker` (this ends the workers of every
TermBridge instance under your account).

## State and logs

By default, `uninstall` keeps the state directory, including terminal output
logs. To delete it as well:

```sh
termbridge uninstall --purge
```

`--purge` deletes the whole state directory and this instance's socket. It
refuses a state directory that is `/`, your home directory or one that contains
it, the current directory, a symbolic link, or one that does not contain
TermBridge's `state/` and `run/` directories.

`--purge` is also deferred, and nothing is purged, when you edited the
`[mcp_servers.termbridge]` section of a Codex or Grok `config.toml` after
installing: that section may still run the launchers in the state directory.
The error names each such file and what in the section differs from what
TermBridge wrote. Either change the section back, or delete the
`[mcp_servers.termbridge]` table and its `[mcp_servers.termbridge.*]` tables
from the file yourself (the rest of the file is kept as you leave it), then run
`termbridge uninstall --purge` again.

A prebuilt release unpacked in the default `TERMBRIDGE_APP_DIR`
(`<state>/app/`) is part of the state directory, so `--purge` removes it and
plain `uninstall` keeps it. If you set `TERMBRIDGE_APP_DIR` somewhere else,
delete that directory yourself.

If you installed with a non-default `TERMBRIDGE_HOME`, set the same value when
you uninstall. Its LaunchAgent plist is inside that state directory.

Finally, remove the `PATH` line you added to `~/.zshrc` for TermBridge, if you
want; `uninstall` does not edit shell startup files.
