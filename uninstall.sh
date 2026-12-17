#!/usr/bin/env bash
# Reverses install.sh. SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: ./uninstall.sh [--purge]

  --purge   also delete your settings and saved art
EOF
}

purge=no
for arg in "$@"; do
    case "$arg" in
        --purge) purge=yes ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

say() { printf '%s\n' "$*"; }

config_home=${XDG_CONFIG_HOME:-$HOME/.config}
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
config_dir=$config_home/glyphboard
unit_file=$config_home/systemd/user/glyphboard.service
desktop_file=$data_home/applications/glyphboard.desktop
autostart=$config_home/autostart/keyrgb.desktop
marker=$config_dir/keyrgb-autostart-disabled

if [[ -e $unit_file ]]; then
    systemctl --user disable --now glyphboard.service || say "Could not stop the service; continuing."
fi
rm -f -- "$unit_file" "$desktop_file"
systemctl --user daemon-reload || true
say "Service and launcher removed."

if [[ -e $marker ]]; then
    if [[ -e $autostart.disabled && ! -e $autostart ]]; then
        mv -- "$autostart.disabled" "$autostart"
        say "KeyRGB autostart restored; it starts at the next login."
    fi
    rm -f -- "$marker"
fi

if [[ $purge == yes ]]; then
    rm -rf -- "$config_dir"
    say "Settings and saved art deleted."
elif [[ -d $config_dir ]]; then
    rmdir -- "$config_dir" 2>/dev/null || say "Settings and saved art kept in $config_dir (use --purge to delete them)."
fi
say "The project folder itself was left alone."
