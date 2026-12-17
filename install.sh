#!/usr/bin/env bash
# Installs or updates glyphboard for the current user. SPDX-License-Identifier: GPL-2.0-or-later
#
#   curl -fsSL https://raw.githubusercontent.com/kopiotrek/glyphboard/main/install.sh | bash
#
# or ./install.sh in a downloaded copy. Run it as yourself: it asks for sudo only when a package
# or the device access rule is missing.
set -euo pipefail

REPO=kopiotrek/glyphboard
REF=${GLYPHBOARD_REF:-main}
URL=http://127.0.0.1:7373
RULE_FILE=/etc/udev/rules.d/70-glyphboard.rules

usage() {
    cat <<'USAGE'
Usage: ./install.sh [--yes] [--replace-keyrgb] [--force]

  --yes              answer yes to every question
  --replace-keyrgb   stop KeyRGB and disable its autostart without asking
  --force            install even if no supported keyboard is found
USAGE
}

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

# The script may arrive through a pipe, so questions go to the terminal, not to stdin.
ask() {
    local answer
    [[ $yes != yes ]] || return 0
    { exec 3<>/dev/tty; } 2>/dev/null || die "no terminal to ask: $1 Run again with --yes to agree."
    read -r -u 3 -p "$1 [Y/n] " answer || answer=n
    exec 3>&-
    [[ -z $answer || $answer == [yY]* ]]
}

# --- checks ---------------------------------------------------------------------------------

usb_present() {
    local dir vendor product
    for dir in /sys/bus/usb/devices/*/; do
        [[ -r $dir/idVendor && -r $dir/idProduct ]] || continue
        read -r vendor < "$dir/idVendor" && read -r product < "$dir/idProduct" || continue
        [[ $vendor != 048d || $product != "$1" ]] || return 0
    done
    return 1
}

check_system() {
    [[ $EUID -ne 0 ]] || die "run this as your own user, without sudo."
    command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1 \
        || die "a systemd user session is needed. Run this from your desktop, not over su or sudo."
    case $app_dir in
        *[%\"\\$]* | *$'\n'*) die "the path contains characters systemd cannot handle: $app_dir" ;;
    esac
    found=()
    if usb_present 600b; then found+=("keyboard"); fi
    if usb_present 7001; then found+=("lightbar"); fi
    if ((${#found[@]})); then
        say "Found: ${found[*]}"
    elif [[ $force == yes ]]; then
        say "No supported keyboard or lightbar found; continuing because of --force."
    else
        die "no supported keyboard (USB 048d:600b) or lightbar (048d:7001) found. Nothing was changed."
    fi
    if ! systemctl --user is-active --quiet glyphboard.service \
            && (exec 3<>/dev/tcp/127.0.0.1/7373) 2>/dev/null; then
        die "another program already uses port 7373. Stop it and run this again. Nothing was changed."
    fi
}

python_ok() { [[ -x /usr/bin/python3 ]] && /usr/bin/python3 -c 'from gi.repository import Gio, GLib' 2>/dev/null; }

install_packages() {
    python_ok && return
    local cmd
    if command -v apt-get >/dev/null; then cmd="apt-get install -y python3 python3-gi"
    elif command -v dnf >/dev/null; then cmd="dnf install -y python3 python3-gobject-base"
    elif command -v pacman >/dev/null; then cmd="pacman -S --needed --noconfirm python python-gobject"
    elif command -v zypper >/dev/null; then cmd="zypper --non-interactive install python3 python3-gobject"
    else die "Python 3 and its GObject bindings (PyGObject) are needed. Install them and run this again."
    fi
    step "A package is missing: Python's GObject bindings"
    ask "Run: sudo $cmd ?" || die "stopped. Nothing was changed."
    # shellcheck disable=SC2086
    sudo $cmd </dev/null || die "the package could not be installed."
    python_ok || die "PyGObject still cannot be loaded by /usr/bin/python3."
}

# --- KeyRGB ---------------------------------------------------------------------------------

keyrgb_running() {
    local pid name
    # The (tray) program, its "python -m keyrgb..." helper windows, or the AppImage.
    for pid in $(pgrep -u "$EUID" -f '(^|[ /])(keyrgb|[Kk]ey[Rr][Gg][Bb][^ /]*\.AppImage)( |$)|-m keyrgb([. ]|$)' || true); do
        # Skip editors, shells and so on that merely mention the file.
        name=$(basename -- "$(readlink "/proc/$pid/exe" 2>/dev/null || true)")
        case ${name,,} in python*|keyrgb*) printf '%s\n' "$pid" ;; esac
    done
}

replace_keyrgb() {
    local pids
    pids=$(keyrgb_running)
    [[ -n $pids || -e $keyrgb_autostart ]] || return 0
    step "KeyRGB is also set up here"
    say "Both programs would overwrite each other's colours. KeyRGB stays installed, but it is stopped"
    say "and no longer starts at login. Uninstalling glyphboard turns its autostart on again."
    if [[ $replace != yes ]]; then
        ask "Let glyphboard take over from KeyRGB?" || die "stopped. KeyRGB was left as it is."
    fi
    if [[ -n $pids ]]; then
        # shellcheck disable=SC2086
        kill $pids 2>/dev/null || true
        for _ in {1..25}; do
            [[ -n $(keyrgb_running) ]] || break
            sleep 0.2
        done
        [[ -z $(keyrgb_running) ]] || die "KeyRGB did not stop. Quit it from its tray menu and run this again."
    fi
    if [[ -e $keyrgb_autostart ]]; then
        [[ ! -e $keyrgb_autostart.disabled ]] || mv -- "$keyrgb_autostart.disabled" "$keyrgb_autostart.disabled.old"
        mv -- "$keyrgb_autostart" "$keyrgb_autostart.disabled"
        mkdir -p -- "$config_home/glyphboard"
        : > "$config_home/glyphboard/keyrgb-autostart-disabled"
    fi
}

# --- device access --------------------------------------------------------------------------

has_rule() {
    grep -qsE "^[^#]*hidraw.*048d.*$1" /etc/udev/rules.d/*.rules /run/udev/rules.d/*.rules \
        /usr/lib/udev/rules.d/*.rules /lib/udev/rules.d/*.rules
}

install_rule() {
    has_rule 600b && has_rule 7001 && return
    step "Access to the keyboard and the lightbar"
    say "Linux lets only root use them. A small rule gives access to whoever sits at this computer:"
    say "  $RULE_FILE"
    ask "Create it with sudo?" || die "stopped. glyphboard cannot control the lights without it."
    sudo tee "$RULE_FILE" >/dev/null <"$source_dir/70-glyphboard.rules" || die "the rule could not be written."
    sudo udevadm control --reload
    sudo udevadm trigger --subsystem-match=hidraw
    sudo udevadm trigger --subsystem-match=usb --attr-match=idVendor=048d
    sudo udevadm settle --timeout=5 || true
}

# --- files and service ---------------------------------------------------------------------

FILES=(glyphboard web glyphboard.service 70-glyphboard.rules install.sh uninstall.sh README.md LICENSE)

# Sets source_dir: the folder of this script, or a download if it came through a pipe.
get_source() {
    local here=
    if [[ -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
        here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
    fi
    if [[ -n $here && -f $here/glyphboard/hw.py ]]; then
        source_dir=$here
    else
        step "Downloading glyphboard ($REF)"
        work=$(mktemp -d)
        trap 'rm -rf -- "$work"' EXIT
        local archive=https://github.com/$REPO/archive/$REF.tar.gz
        if command -v curl >/dev/null; then curl -fsSL -o "$work/src.tar.gz" "$archive"
        elif command -v wget >/dev/null; then wget -qO "$work/src.tar.gz" "$archive"
        else die "curl or wget is needed."
        fi || die "the download failed: $archive"
        mkdir "$work/src"
        tar -xzf "$work/src.tar.gz" -C "$work/src" --strip-components=1 || die "the download is damaged."
        source_dir=$work/src
    fi
    local file
    for file in "${FILES[@]}"; do
        [[ -e $source_dir/$file ]] || die "$file is missing from $source_dir."
    done
}

# The program gets its own copy, so the downloaded folder can be deleted.
copy_files() {
    [[ $source_dir != "$app_dir" ]] || return 0
    local file
    rm -rf -- "$app_dir.new"
    mkdir -p -- "$app_dir.new"
    for file in "${FILES[@]}"; do cp -R -- "$source_dir/$file" "$app_dir.new/"; done
    find "$app_dir.new" -name __pycache__ -prune -exec rm -rf {} +
    rm -rf -- "$app_dir.old"
    [[ ! -e $app_dir ]] || mv -- "$app_dir" "$app_dir.old"
    mv -- "$app_dir.new" "$app_dir"
    rm -rf -- "$app_dir.old"
}

write_unit() {
    local unit=$config_home/systemd/user/glyphboard.service desktop=$data_home/applications/glyphboard.desktop template
    mkdir -p -- "${unit%/*}" "${desktop%/*}"
    template=$(<"$app_dir/glyphboard.service")
    printf '%s\n' "${template//@PROJECT_DIR@/"$app_dir"}" > "$unit"
    cat > "$desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=glyphboard
Comment=Paint the keyboard lights as ASCII art
Exec=xdg-open $URL
Icon=input-keyboard
Terminal=false
Categories=Settings;HardwareSettings;
Keywords=keyboard;rgb;light;led;
DESKTOP
}

start_service() {
    systemctl --user daemon-reload
    systemctl --user --quiet enable glyphboard.service
    systemctl --user reset-failed glyphboard.service 2>/dev/null || true
    systemctl --user restart glyphboard.service
    local status=
    for _ in {1..25}; do
        status=$(/usr/bin/python3 -c '
import json, sys, urllib.request
hw = json.load(urllib.request.urlopen(sys.argv[1] + "/api/state", timeout=2))["hw"]
print("\n".join(f"  {name}: {value}" for name, value in hw.items()))' "$URL" 2>/dev/null) && break
        sleep 0.2
    done
    [[ -n $status ]] || die "glyphboard did not start. See: journalctl --user -u glyphboard"
    step "glyphboard is running and starts by itself when you log in"
    say "$status"
    if ! systemctl --user is-active --quiet graphical-session.target; then
        say "Note: your desktop does not use graphical-session.target, so autostart may not work."
        say "In that case let it run at login: systemctl --user start glyphboard"
    fi
    say
    say "Open it:    $URL  (or \"glyphboard\" in the app menu)"
    say "Remove it:  $app_dir/uninstall.sh"
}

# Everything runs from here, so that a download cut off halfway does nothing.
main() {
    yes=no replace=no force=no source_dir='' work=''
    local arg
    for arg in "$@"; do
        case $arg in
            --yes|-y) yes=yes ;;
            --replace-keyrgb) replace=yes ;;
            --force) force=yes ;;
            -h|--help) usage; exit 0 ;;
            *) usage >&2; exit 2 ;;
        esac
    done
    config_home=${XDG_CONFIG_HOME:-$HOME/.config}
    data_home=${XDG_DATA_HOME:-$HOME/.local/share}
    app_dir=$data_home/glyphboard
    keyrgb_autostart=$config_home/autostart/keyrgb.desktop

    check_system
    get_source
    install_packages
    /usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || die "Python 3.10 or newer is needed."
    install_rule
    replace_keyrgb
    copy_files
    write_unit
    start_service
}

main "$@"
