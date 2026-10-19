# DRAFT Homebrew formula for a tap repository (e.g. BananaIIya/homebrew-termbridge
# -> `brew install BananaIIya/termbridge/termbridge`). Not usable until a GitHub
# Release exists. See docs/RELEASING.md for the caveats.
class Termbridge < Formula
  desc "Let Codex see and drive agent CLIs in managed local terminals over MCP"
  homepage "https://github.com/BananaIIya/termbridge"
  version "0.1.0"
  license "MIT"

  # The sha256 values stay TODO until the release is built: copy them from the
  # SHA256SUMS file attached to the GitHub Release for this version.
  on_arm do
    url "https://github.com/BananaIIya/termbridge/releases/download/v#{version}/termbridge-#{version}-darwin-arm64.tar.gz"
    sha256 "TODO"
  end
  on_intel do
    url "https://github.com/BananaIIya/termbridge/releases/download/v#{version}/termbridge-#{version}-darwin-x64.tar.gz"
    sha256 "TODO"
  end

  depends_on :macos
  depends_on "node"

  def install
    # Only what the CLI and MCP server use at runtime, not the tarball's source,
    # tests or CI files. The CLI finds its root by package.json next to
    # native/Cargo.toml; `termbridge install` reads skills/ and writes the
    # plugin files (.codex-plugin, .mcp.json, .agents) there; Codex starts
    # bin/termbridge-mcp.mjs.
    libexec.install %w[package.json dist node_modules skills bin .codex-plugin .mcp.json .agents]
    (libexec/"native").install "native/Cargo.toml"
    prefix.install "THIRD_PARTY_LICENSES"
    (bin/"termbridge").write <<~SH
      #!/bin/sh
      exec "#{Formula["node"].opt_bin}/node" "#{opt_libexec}/dist/apps/cli/main.js" "$@"
    SH
  end

  def caveats
    <<~EOS
      Finish setup (LaunchAgent, Codex/Grok MCP config, skill):
        termbridge install

      Run `termbridge install` again after every `brew upgrade termbridge`.
      The MCP launcher it writes points at this version's Cellar directory.

      Before `brew uninstall termbridge`, run:
        termbridge uninstall
      It stops the managed terminals and removes the LaunchAgent and the Codex
      and Grok entries; Homebrew does not know about them.
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/termbridge --version")
    assert_match "termbridged", shell_output("#{libexec}/dist/native/termbridged --version")
  end
end
