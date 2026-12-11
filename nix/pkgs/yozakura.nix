{
  lib,
  rustPlatform,
  pkg-config,
  aws-lc,
}:
rustPlatform.buildRustPackage {
  pname = "yozakura";
  version = "0.2.0";

  src = ../../agent;

  cargoLock = {
    lockFile = ../../agent/Cargo.lock;
  };

  nativeBuildInputs = [ pkg-config ];
  buildInputs = [ aws-lc ];

  doCheck = true;

  meta = {
    description = "Unified NixOS host binary for yozakura (SSM secrets, weekly digest, Dracula-Sakura MOTD)";
    license = lib.licenses.mit;
    mainProgram = "yozakura";
    platforms = lib.platforms.linux;
  };
}
