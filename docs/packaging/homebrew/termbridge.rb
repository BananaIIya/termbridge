# DRAFT Homebrew formula for a tap repository (e.g. BananaIIya/homebrew-termbridge
# -> `brew install BananaIIya/termbridge/termbridge`). Not usable until a GitHub
# Release exists; fill in the version and sha256 values from its SHA256SUMS.
# See docs/RELEASING.md for the caveats.
class Termbridge < Formula
  desc "Let Codex see and drive agent CLIs in managed local terminals over MCP"
  homepage "https://github.com/BananaIIya/codex_terminal"
  version "0.1.0"
  license "TODO" # MIT or Apache-2.0, matching LICENSE

  on_arm do
    url "https://github.com/BananaIIya/codex_terminal/releases/download/v#{version}/termbridge-#{version}-darwin-arm64.tar.gz"
    sha256 "TODO"
  end
  on_intel do
    url "https://github.com/BananaIIya/codex_terminal/releases/download/v#{version}/termbridge-#{version}-darwin-x64.tar.gz"
    sha256 "TODO"
  end

  depends_on :macos
  depends_on "node"

  def install
    libexec.install Dir["*", ".*"].reject { |f| %w[. ..].include?(File.basename(f)) }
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
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/termbridge --version")
    assert_match "termbridged", shell_output("#{libexec}/dist/native/termbridged --version")
  end
end
