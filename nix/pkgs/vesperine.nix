{
  lib,
  rustPlatform,
  pkg-config,
  aws-lc,
}:
rustPlatform.buildRustPackage {
  pname = "vesperine";
  version = "0.2.0";

  src = ../../agent;

  cargoLock = {
    lockFile = ../../agent/Cargo.lock;
  };

  nativeBuildInputs = [ pkg-config ];
  buildInputs = [ aws-lc ];

  doCheck = true;

  meta = {
    description = "Unified NixOS host binary for vesperine (SSM secrets, weekly digest, Dracula-Sakura MOTD)";
    license = lib.licenses.mit;
    mainProgram = "vesperine";
    platforms = lib.platforms.linux;
  };
}
