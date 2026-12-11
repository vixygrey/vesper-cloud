{ lib, pkgs, ... }:
{
  # Graviton ARM64 uses UEFI boot; disable amazon-init so UserData is never evaluated as Nix (FR-INFRA-004).
  ec2.efi = true;
  virtualisation = {
    amazon-init.enable = false;
    diskSize = 30 * 1024;
  };

  # Guarded one-time formatter for the standalone retained /srv EBS volume.
  # Never touches any block device that already carries a filesystem or partition table.
  systemd.services.srv-volume-init = {
    description = "Format uninitialized /srv EBS data volume with filesystem label srv";
    wantedBy = [ "local-fs-pre.target" ];
    before = [
      "local-fs-pre.target"
      "srv.mount"
    ];
    unitConfig = {
      DefaultDependencies = false;
      ConditionPathExists = "!/dev/disk/by-label/srv";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    path = with pkgs; [
      util-linux
      e2fsprogs
      coreutils
      gawk
    ];
    script = ''
      set -euo pipefail
      if [[ -e /dev/disk/by-label/srv ]]; then
        exit 0
      fi

      ROOT_SRC="$(findmnt -n -o SOURCE / || true)"
      ROOT_PKNAME="$(lsblk -no PKNAME "$ROOT_SRC" 2>/dev/null || true)"

      CANDIDATE=""
      while IFS= read -r dev; do
        [[ -z "$dev" ]] && continue
        base="$(basename "$dev")"
        if [[ "$base" == "$ROOT_PKNAME" ]]; then
          continue
        fi
        # Only consider completely empty whole disks (no filesystem, no partition table).
        if ! blkid "$dev" >/dev/null 2>&1; then
          CANDIDATE="$dev"
          break
        fi
      done < <(lsblk -dn -o PATH,TYPE | awk '$2 == "disk" { print $1 }')

      if [[ -n "$CANDIDATE" ]]; then
        mkfs.ext4 -L srv -m 1 "$CANDIDATE"
        udevadm settle --timeout=15 || true
      fi
    '';
  };

  fileSystems."/srv" = {
    device = "/dev/disk/by-label/srv";
    fsType = "ext4";
    options = [
      "defaults"
      "noatime"
      "nofail"
      "x-systemd.requires=srv-volume-init.service"
      "x-systemd.after=srv-volume-init.service"
    ];
  };

  swapDevices = [
    {
      device = "/swapfile";
      size = 2048;
    }
  ];

  boot.kernel.sysctl = {
    "vm.swappiness" = lib.mkDefault 10;
  };
}
