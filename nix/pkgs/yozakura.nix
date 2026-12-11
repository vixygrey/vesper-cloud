{
  lib,
  rustPlatform,
}:
rustPlatform.buildRustPackage {
  pname = "yozakura";
  version = "0.2.0";

  src = ../../agent;

  cargoLock = {
    lockFile = ../../agent/Cargo.lock;
  };

  doCheck = true;

  meta = {
    description = "Unified NixOS host binary for yozakura (SSM secrets, weekly digest, Dracula-Sakura MOTD)";
    license = lib.licenses.mit;
    mainProgram = "yozakura";
    platforms = lib.platforms.linux;
  };
}
