#!/usr/bin/env bash
# Reverses install.sh. SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

usage() {
    cat <<'USAGE'
Usage: uninstall.sh [--purge]

  --purge   also delete your settings, saved art and animations
USAGE
}

say() { printf '%s\n' "$*"; }

# One function, because this script may delete its own file.
main() {
    local purge=no arg
    for arg in "$@"; do
        case $arg in
            --purge) purge=yes ;;
            -h|--help) usage; exit 0 ;;
            *) usage >&2; exit 2 ;;
        esac
    done
    [[ $EUID -ne 0 ]] || { say "Run this as your own user, without sudo." >&2; exit 1; }

    local config_home=${XDG_CONFIG_HOME:-$HOME/.config} data_home=${XDG_DATA_HOME:-$HOME/.local/share}
    local config_dir=$config_home/glyphboard app_dir=$data_home/glyphboard
    local unit=$config_home/systemd/user/glyphboard.service autostart=$config_home/autostart/keyrgb.desktop
    local marker=$config_dir/keyrgb-autostart-disabled rule=/etc/udev/rules.d/70-glyphboard.rules

    if [[ -e $unit ]]; then
        systemctl --user disable --now glyphboard.service || say "Could not stop the service; continuing."
    fi
    rm -f -- "$unit" "$data_home/applications/glyphboard.desktop"
    systemctl --user daemon-reload || true
    cd /
    rm -rf -- "$app_dir" "$app_dir.new" "$app_dir.old"
    say "glyphboard removed."

    if [[ -e $marker ]]; then
        if [[ -e $autostart.disabled && ! -e $autostart ]]; then
            mv -- "$autostart.disabled" "$autostart"
            say "KeyRGB starts again at the next login."
        fi
        rm -f -- "$marker"
    fi
    if [[ -e $rule ]]; then
        say "Removing the device access rule needs sudo."
        if sudo rm -f -- "$rule" && sudo udevadm control --reload; then say "Rule removed."
        else say "It was left in place: $rule"; fi
    fi
    if [[ $purge == yes ]]; then
        rm -rf -- "$config_dir"
        say "Settings, saved art and animations deleted."
    elif [[ -d $config_dir ]]; then
        rmdir -- "$config_dir" 2>/dev/null || say "Settings, saved art and animations kept in $config_dir (--purge deletes them)."
    fi
}

main "$@"
