cask "guvercin" do
  version "0.6.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://github.com/guvercin-email/guvercin-desktop/releases/download/v#{version}/guvercin_#{version}_universal.dmg"
  name "Guvercin"
  desc "Privacy-first desktop email client"
  homepage "https://github.com/guvercin-email/guvercin-desktop"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :big_sur"

  app "guvercin.app"

  zap trash: [
    "~/Library/Application Support/com.guvercin.app",
    "~/Library/Caches/com.guvercin.app",
    "~/Library/LaunchAgents/com.guvercin.app.plist",
    "~/Library/Logs/com.guvercin.app",
    "~/Library/Preferences/com.guvercin.app.plist",
    "~/Library/Saved Application State/com.guvercin.app.savedState",
    "~/Library/Services/Send with guvercin.workflow",
    "~/Library/WebKit/com.guvercin.app",
  ]
end
