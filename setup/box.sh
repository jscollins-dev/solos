#!/usr/bin/env bash
# Sets up a SOLOS box on a fresh Ubuntu server (24.04 or later). Run as root. Safe to run again.
#
#   box.sh base     users, swap, packages, Node, the solos command, Claude Code for executor users
#   box.sh harden   SSH keys only, no root login, only the admin (and SOLOS_SSH_EXECUTORS) may log in, firewall on.
#                   Run it only after you have logged in as the admin user in a second terminal.
#
# Settings come from the environment (an owner keeps their values in their solos-config box.json):
#   SOLOS_HOSTNAME     host name, for example box
#   SOLOS_ADMIN        the owner's login user, for example sam
#   SOLOS_ADMIN_KEY    the owner's SSH public key (one line)
#   SOLOS_EXECUTORS    space-separated executor users, for example "claude muse"
#   SOLOS_SSH_EXECUTORS  executor users that log in over SSH (hosted agents that wake elsewhere, for example "muse");
#                      harden lets them in next to the admin. Their keys go in their own ~/.ssh/authorized_keys.
#   SOLOS_CORE_REPO    git URL of the solos core
#   SOLOS_SWAP_GB      swap size in GB (default 2; 0 for none)
#   SOLOS_TIMEZONE     the owner's time zone, for example America/New_York (default UTC); job checkpoints are stamped in it
set -euo pipefail

need() { [ -n "${!1:-}" ] || { echo "Missing $1. See the top of this script." >&2; exit 2; }; }
say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Run as root." >&2; exit 2; }

base() {
  need SOLOS_HOSTNAME; need SOLOS_ADMIN; need SOLOS_ADMIN_KEY; need SOLOS_EXECUTORS; need SOLOS_CORE_REPO
  export DEBIAN_FRONTEND=noninteractive

  say "Host name: $SOLOS_HOSTNAME"
  hostnamectl set-hostname "$SOLOS_HOSTNAME"
  timedatectl set-timezone "${SOLOS_TIMEZONE:-UTC}"

  say "Packages"
  apt-get update -qq
  apt-get -y -qq upgrade
  apt-get -y -qq install git curl ca-certificates jq ufw unattended-upgrades nodejs gh
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "Node 22 or later is required; this release ships $(node --version)." >&2; exit 1; }
  dpkg-reconfigure -f noninteractive unattended-upgrades

  local gb="${SOLOS_SWAP_GB:-2}"
  if [ "$gb" != 0 ] && ! swapon --show | grep -q .; then
    say "Swap: ${gb} GB"
    fallocate -l "${gb}G" /swapfile && chmod 600 /swapfile && mkswap -q /swapfile && swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi

  say "Admin user: $SOLOS_ADMIN (sudo, SSH key)"
  id "$SOLOS_ADMIN" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$SOLOS_ADMIN" >/dev/null
  usermod -aG sudo "$SOLOS_ADMIN"
  echo "$SOLOS_ADMIN ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/10-solos-admin" && chmod 440 /etc/sudoers.d/10-solos-admin
  install -d -m 700 -o "$SOLOS_ADMIN" -g "$SOLOS_ADMIN" "/home/$SOLOS_ADMIN/.ssh"
  grep -qxF "$SOLOS_ADMIN_KEY" "/home/$SOLOS_ADMIN/.ssh/authorized_keys" 2>/dev/null || echo "$SOLOS_ADMIN_KEY" >> "/home/$SOLOS_ADMIN/.ssh/authorized_keys"
  chown "$SOLOS_ADMIN:$SOLOS_ADMIN" "/home/$SOLOS_ADMIN/.ssh/authorized_keys" && chmod 600 "/home/$SOLOS_ADMIN/.ssh/authorized_keys"
  chmod 750 "/home/$SOLOS_ADMIN"

  for u in $SOLOS_EXECUTORS; do
    say "Executor user: $u (no sudo; SSH login only if listed in SOLOS_SSH_EXECUTORS)"
    id "$u" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$u" >/dev/null
    chmod 750 "/home/$u"
  done

  say "The solos command (one shared copy, owned by the admin, read-only for executors)"
  install -d -m 755 -o "$SOLOS_ADMIN" -g "$SOLOS_ADMIN" /opt/solos
  if [ ! -d /opt/solos/core/.git ]; then sudo -u "$SOLOS_ADMIN" git clone -q "$SOLOS_CORE_REPO" /opt/solos/core; else sudo -u "$SOLOS_ADMIN" git -C /opt/solos/core pull -q --ff-only; fi
  ln -sf /opt/solos/core/cli/solos.mjs /usr/local/bin/solos

  for u in $SOLOS_EXECUTORS; do
    say "Claude Code for $u"
    sudo -u "$u" -i bash -c 'command -v claude >/dev/null || [ -x ~/.local/bin/claude ] || curl -fsSL https://claude.ai/install.sh | bash' >/dev/null
    sudo -u "$u" -i bash -c 'grep -q "/.local/bin" ~/.profile || echo "PATH=\"\$HOME/.local/bin:\$PATH\"" >> ~/.profile'
  done

  say "Done. Next: log in as $SOLOS_ADMIN in a second terminal, then run: box.sh harden"
}

harden() {
  need SOLOS_ADMIN
  [ -s "/home/$SOLOS_ADMIN/.ssh/authorized_keys" ] || { echo "No key for $SOLOS_ADMIN; refusing to lock root out." >&2; exit 1; }
  local users="$SOLOS_ADMIN ${SOLOS_SSH_EXECUTORS:-}"; users="$(echo $users)"
  say "SSH: keys only, no root, only $users"
  cat > /etc/ssh/sshd_config.d/10-solos.conf <<EOF
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers $users
EOF
  sshd -t
  systemctl reload ssh
  say "Firewall: SSH only"
  ufw allow OpenSSH >/dev/null
  ufw --force enable >/dev/null
  ufw status | head -5
}

case "${1:-}" in
  base) base ;;
  harden) harden ;;
  *) echo "Usage: box.sh base | harden" >&2; exit 2 ;;
esac
