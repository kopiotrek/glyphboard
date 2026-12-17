#!/usr/bin/env bash
# Installs glyphboard for the current user. Needs no root. SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: ./install.sh [--replace-keyrgb]

  --replace-keyrgb   stop KeyRGB and disable its autostart without asking
EOF
}

replace_keyrgb=no
for arg in "$@"; do
    case "$arg" in
        --replace-keyrgb) replace_keyrgb=yes ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[[ $EUID -ne 0 ]] || die "run this as your own user, not as root."

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
config_home=${XDG_CONFIG_HOME:-$HOME/.config}
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
unit_file=$config_home/systemd/user/glyphboard.service
desktop_file=$data_home/applications/glyphboard.desktop
autostart=$config_home/autostart/keyrgb.desktop
marker=$config_home/glyphboard/keyrgb-autostart-disabled
url=http://127.0.0.1:7373

case $project_dir in
    *[%\"\\$]* | *$'\n'*) die "the project path contains characters systemd cannot handle: $project_dir" ;;
esac

# --- requirements -------------------------------------------------------------------------

[[ -x /usr/bin/python3 ]] || die "/usr/bin/python3 is missing."
/usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || die "Python 3.10 or newer is needed."
/usr/bin/python3 -c 'from gi.repository import Gio, GLib' 2>/dev/null \
    || die "python3-gi is missing. Install it with: sudo apt install python3-gi"
for file in glyphboard/hw.py glyphboard/__main__.py web/index.html glyphboard.service; do
    [[ -f $project_dir/$file ]] || die "$file is missing from $project_dir."
done

# --- KeyRGB ---------------------------------------------------------------------------------

keyrgb_pids() {
    # The (tray) program, its "python -m keyrgb..." helper windows, or the AppImage.
    pgrep -u "$EUID" -f '(^|[ /])(keyrgb|[Kk]ey[Rr][Gg][Bb][^ /]*\.AppImage)( |$)|-m keyrgb([. ]|$)' || true
}

keyrgb_running() {
    local pid name
    for pid in $(keyrgb_pids); do
        # Skip editors, shells and so on that merely mention the file.
        name=$(basename -- "$(readlink "/proc/$pid/exe" 2>/dev/null || true)")
        case ${name,,} in python*|keyrgb*) printf '%s\n' "$pid" ;; esac
    done
}

pids=$(keyrgb_running)
if [[ -n $pids || -e $autostart ]]; then
    say "KeyRGB was found on this account:"
    [[ -z $pids ]] || say "  - it is running (pid ${pids//$'\n'/, })"
    [[ ! -e $autostart ]] || say "  - it starts at login ($autostart)"
    say "KeyRGB and glyphboard cannot share the keyboard: each would overwrite the other's colours."
    say "Continuing stops KeyRGB and renames its autostart entry to keyrgb.desktop.disabled."
    say "KeyRGB itself stays installed, and uninstall.sh restores the autostart entry."
    if [[ $replace_keyrgb != yes ]]; then
        [[ -t 0 ]] || die "nobody to ask. Run again with --replace-keyrgb to agree. Nothing was changed."
        read -r -p "Replace KeyRGB? [y/N] " answer
        [[ $answer == [yY]* ]] || die "stopped. Nothing was changed."
    fi
    if [[ -n $pids ]]; then
        # shellcheck disable=SC2086
        kill $pids 2>/dev/null || true
        for _ in {1..25}; do
            [[ -n $(keyrgb_running) ]] || break
            sleep 0.2
        done
        [[ -z $(keyrgb_running) ]] || die "KeyRGB did not stop. Quit it from its tray menu and run this again."
        say "KeyRGB stopped."
    fi
    if [[ -e $autostart ]]; then
        [[ ! -e $autostart.disabled ]] || mv -- "$autostart.disabled" "$autostart.disabled.old"
        mv -- "$autostart" "$autostart.disabled"
        mkdir -p -- "$(dirname -- "$marker")"
        : > "$marker"
        say "KeyRGB autostart disabled."
    fi
fi

# --- device permissions -----------------------------------------------------------------------

has_rule() {
    grep -qsE "^[^#]*hidraw.*048d.*$1" /etc/udev/rules.d/*.rules /run/udev/rules.d/*.rules \
        /usr/lib/udev/rules.d/*.rules
}

missing=()
has_rule 600b || missing+=(600b)
has_rule 7001 || missing+=(7001)
if ((${#missing[@]})); then
    say
    say "WARNING: no udev rule gives you access to these controllers: ${missing[*]}"
    say "(600b = keyboard, 7001 = lightbar). Without it glyphboard starts but cannot light them."
    say "Create the rule with these commands, then restart glyphboard:"
    for pid in "${missing[@]}"; do
        say "  echo 'KERNEL==\"hidraw*\", ATTRS{idVendor}==\"048d\", ATTRS{idProduct}==\"$pid\", TAG+=\"uaccess\"' | sudo tee -a /etc/udev/rules.d/70-glyphboard.rules"
    done
    say "  sudo udevadm control --reload && sudo udevadm trigger --subsystem-match=hidraw"
    say
else
    say "udev access rules for the keyboard and the lightbar: found."
fi

# --- files ----------------------------------------------------------------------------------------

mkdir -p -- "$(dirname -- "$unit_file")" "$(dirname -- "$desktop_file")"
template=$(<"$project_dir/glyphboard.service")
printf '%s\n' "${template//@PROJECT_DIR@/"$project_dir"}" > "$unit_file"
cat > "$desktop_file" <<EOF
[Desktop Entry]
Type=Application
Name=glyphboard
Comment=Paint the keyboard lights as ASCII art
Exec=xdg-open $url
Icon=input-keyboard
Terminal=false
Categories=Settings;HardwareSettings;
Keywords=keyboard;rgb;light;led;
EOF

# --- service ----------------------------------------------------------------------------------------

systemctl --user daemon-reload
systemctl --user enable glyphboard.service
systemctl --user reset-failed glyphboard.service 2>/dev/null || true
systemctl --user restart glyphboard.service

for _ in {1..25}; do
    if (exec 3<>/dev/tcp/127.0.0.1/7373) 2>/dev/null; then
        say "glyphboard is running: $url"
        exit 0
    fi
    sleep 0.2
done
die "the service did not answer on $url. See: journalctl --user -u glyphboard.service"
