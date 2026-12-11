# Shared systemd sandboxing preset targeting `systemd-analyze security <= 4.0` (NFR-SEC-007).
{
  stateDir ? null,
  readWritePaths ? [ ],
  capabilities ? [ ],
  memoryMax ? "64M",
  dynamicUser ? false,
  notifyOnFailure ? true,
}:
let
  rwPaths = (if stateDir != null then [ stateDir ] else [ ]) ++ readWritePaths;
in
{
  unitConfig =
    if notifyOnFailure then
      {
        OnFailure = [ "notify-ntfy@%n.service" ];
      }
    else
      { };

  serviceConfig = {
    NoNewPrivileges = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectKernelLogs = true;
    ProtectControlGroups = true;
    ProtectClock = true;
    ProtectHostname = true;
    ProtectProc = "invisible";
    ProcSubset = "pid";
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
      "AF_UNIX"
    ];
    RestrictNamespaces = true;
    RestrictRealtime = true;
    RestrictSUIDSGID = true;
    LockPersonality = true;
    MemoryDenyWriteExecute = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [
      "@system-service"
      "~@privileged"
      "~@resources"
    ];
    UMask = "0077";
    CapabilityBoundingSet = capabilities;
    AmbientCapabilities = capabilities;
    MemoryMax = memoryMax;
    DynamicUser = dynamicUser;
  }
  // (if rwPaths != [ ] then { ReadWritePaths = rwPaths; } else { });
}
