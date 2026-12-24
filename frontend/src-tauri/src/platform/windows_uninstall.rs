use std::path::Path;

/// Windows stores the executable path quoted when it contains spaces.
pub(super) fn executable_and_args(command: &str) -> Option<(&Path, &str)> {
    let command = command.trim_start();
    let (program, args) = if let Some(quoted) = command.strip_prefix('"') {
        quoted.split_once('"')?
    } else {
        command.split_at(command.find([' ', '\t']).unwrap_or(command.len()))
    };
    let path = Path::new(program);
    path.is_absolute().then_some((path, args.trim()))
}

pub(super) fn same_path(path: &Path, expected: &Path) -> bool {
    path.is_absolute() && path.canonicalize().is_ok_and(|actual| actual == expected)
}

/// The bundled NSIS installer stores a quoted install directory, the installed
/// executable as its display icon, and a sibling uninstall.exe. Any supported
/// quiet invocation of that uninstaller may add /S.
pub(super) fn nsis_arguments(
    running_exe: &Path,
    uninstaller: &Path,
    install_location: &str,
    display_icon: &str,
    command: &str,
) -> Option<&'static [&'static str]> {
    let location = Path::new(install_location.trim().trim_matches('"'));
    let icon = Path::new(display_icon.trim().trim_matches('"'));
    let (program, args) = executable_and_args(command)?;
    let install_dir = running_exe.parent()?;
    if uninstaller.parent() != Some(install_dir)
        || !uninstaller
            .file_name()?
            .eq_ignore_ascii_case("uninstall.exe")
        || !same_path(location, install_dir)
        || !same_path(icon, running_exe)
        || !same_path(program, uninstaller)
        || !program.file_name()?.eq_ignore_ascii_case("uninstall.exe")
    {
        return None;
    }
    match args {
        "" => Some(&[]),
        "/S" => Some(&["/S"]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn nsis_entry_must_match_the_running_copy_and_its_uninstaller() {
        let temp = tempfile::tempdir().unwrap();
        let active = temp.path().join("Active Install");
        let other = temp.path().join("Other Install");
        for dir in [&active, &other] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("app.exe"), "").unwrap();
            fs::write(dir.join("uninstall.exe"), "").unwrap();
        }
        let exe = active.join("app.exe").canonicalize().unwrap();
        let uninstall = active.join("uninstall.exe").canonicalize().unwrap();
        let location = format!("\"{}\"", active.display());
        let icon = format!("\"{}\"", active.join("app.exe").display());
        let command = format!("\"{}\" /S", active.join("uninstall.exe").display());
        let other_command = format!("\"{}\" /S", other.join("uninstall.exe").display());
        let override_dir = format!("{command} _?={}", other.display());
        let msi = format!("\"{}\" /I {{GUID}}", other.join("msiexec.exe").display());
        assert_eq!(
            nsis_arguments(&exe, &uninstall, &location, &icon, &command),
            Some(["/S"].as_slice())
        );
        assert_eq!(
            nsis_arguments(
                &exe,
                &uninstall,
                &location,
                &icon,
                &command[..command.len() - 3]
            ),
            Some([].as_slice())
        );
        for (dir, display, raw) in [
            (other.to_str().unwrap(), icon.as_str(), command.as_str()),
            (
                location.as_str(),
                other.join("app.exe").to_str().unwrap(),
                command.as_str(),
            ),
            (&location, &icon, &other_command),
            (&location, &icon, &override_dir),
            (&location, &icon, &msi),
            (&location, &icon, "uninstall.exe /S"),
        ] {
            assert_eq!(nsis_arguments(&exe, &uninstall, dir, display, raw), None);
        }
    }
}
