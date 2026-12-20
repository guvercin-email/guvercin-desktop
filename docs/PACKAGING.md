# Packaging & Distribution Guide

Guvercin maintains ready-to-submit package manager manifests under `packaging/`.

## 1. Sync Version & SHA-256 Checksums

After publishing a GitHub Release with `SHA256SUMS.txt` containing:
- `guvercin_<VERSION>_universal.dmg`
- `guvercin_<VERSION>_x64-setup.exe`
- `guvercin_<VERSION>_amd64.deb`

Run the generator to deterministically update all manifests:

```bash
node scripts/generate-packaging.mjs --version 0.7.0 --checksums path/to/SHA256SUMS.txt
```

Use `--dry-run` to preview changes without writing files.

---

## 2. Homebrew Cask (macOS)

Manifest: `packaging/homebrew/guvercin.rb`

1. Fork [homebrew-cask](https://github.com/Homebrew/homebrew-cask) (or use your own tap `homebrew-tap`).
2. Copy `packaging/homebrew/guvercin.rb` to `Casks/g/guvercin.rb`.
3. Audit and test locally:
   ```bash
   brew audit --cask --strict --online Casks/g/guvercin.rb
   brew install --cask Casks/g/guvercin.rb
   ```
4. Open a pull request against `Homebrew/homebrew-cask` with the title `guvercin <VERSION>`.

---

## 3. Winget (Windows)

Manifests:
- `packaging/winget/Guvercin.Guvercin.yaml`
- `packaging/winget/Guvercin.Guvercin.installer.yaml`
- `packaging/winget/Guvercin.Guvercin.locale.en-US.yaml`

1. Fork [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs).
2. Copy all three YAML files to `manifests/g/Guvercin/Guvercin/<VERSION>/`.
3. Validate locally on Windows:
   ```powershell
   winget validate --manifest manifests\g\Guvercin\Guvercin\<VERSION>
   ```
4. Open a pull request against `microsoft/winget-pkgs` (or submit via `wingetcreate`).

---

## 4. AUR (Arch Linux)

Manifest: `packaging/aur/PKGBUILD`

1. Clone the AUR package repository:
   ```bash
   git clone ssh://aur@aur.archlinux.org/guvercin-bin.git
   ```
2. Copy `packaging/aur/PKGBUILD` into the cloned repo and regenerate `.SRCINFO`:
   ```bash
   makepkg --printsrcinfo > .SRCINFO
   ```
3. Verify the package builds cleanly:
   ```bash
   makepkg -si
   ```
4. Commit `PKGBUILD` and `.SRCINFO` and push to `aur.archlinux.org`.

---

## 5. Flathub (Flatpak)

Manifest template: `packaging/flatpak/email.guvercin.Guvercin.yml`

1. Test the manifest locally with `flatpak-builder`:
   ```bash
   flatpak-builder --force-clean --user --install build-dir packaging/flatpak/email.guvercin.Guvercin.yml
   flatpak run email.guvercin.Guvercin
   ```
2. Add AppStream metadata (`email.guvercin.Guvercin.metainfo.xml`) as required by Flathub's quality guidelines.
3. Fork [flathub/flathub](https://github.com/flathub/flathub), add `email.guvercin.Guvercin.yml` on a new branch from `new-pr`, and open a pull request.
