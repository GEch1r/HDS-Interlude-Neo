$ErrorActionPreference = 'Stop'

& rustup show active-toolchain
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
exit $LASTEXITCODE
