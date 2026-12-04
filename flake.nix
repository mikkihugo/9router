{
  description = "9Router standalone gateway";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/ddb397fda8b255035d717e1d2b9170f57a8edfc7";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      dependencies = pkgs.stdenvNoCC.mkDerivation {
        name = "9router-bun-dependencies";
        src = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = pkgs.lib.fileset.unions [ ./package.json ./bun.lock ];
        };
        nativeBuildInputs = [ pkgs.bun ];
        dontBuild = true;
        dontFixup = true;
        installPhase = ''
          export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
          bun install --frozen-lockfile --ignore-scripts --linker=hoisted --backend=copyfile
          mv node_modules "$out"
        '';
        outputHashMode = "recursive";
        outputHash = "sha256-jDC0QziA79Hms/i/UQodX2a7UnxUzyw7zFJXCoZXiIo=";
      };
      gateway = pkgs.stdenvNoCC.mkDerivation {
        pname = "9router-standalone";
        version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
        src = self;
        nativeBuildInputs = [ pkgs.bun pkgs.nodejs_26 pkgs.makeWrapper pkgs.curl ];
        dontStrip = true;
        postPatch = ''
          font=$(find ${pkgs.inter}/share/fonts -name InterVariable.ttf -print -quit)
          test -n "$font"
          cp "$font" src/app/InterVariable.ttf
          substituteInPlace src/app/layout.js \
            --replace-fail 'import { Inter } from "next/font/google";' 'import Inter from "next/font/local";' \
            --replace-fail 'subsets: ["latin"],' 'src: "./InterVariable.ttf", weight: "100 900",'
        '';
        buildPhase = ''
          runHook preBuild
          cp -r ${dependencies} node_modules
          chmod -R u+w node_modules
          export NEXT_TELEMETRY_DISABLED=1
          export DATA_DIR="$TMPDIR/build-data"
          bun --bun node_modules/next/dist/bin/next build --webpack
          node scripts/copy-standalone-assets.mjs
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out/bin" "$out/lib/9router"
          cp -a .next/standalone/. "$out/lib/9router/"
          cp -a open-sse "$out/lib/9router/"
          mkdir -p "$out/lib/9router/src"
          cp -a src/mitm "$out/lib/9router/src/"
          ln -s ${dependencies} "$out/lib/node_modules"
          makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/9router-standalone" \
            --add-flags "$out/lib/9router/custom-server.js" \
            --set-default NODE_ENV production \
            --set-default PORT 20128 \
            --set-default HOSTNAME 127.0.0.1 \
            --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.ffmpeg ]}
          runHook postInstall
        '';
        doInstallCheck = true;
        installCheckPhase = ''
          runHook preInstallCheck
          export PORT=20128 HOSTNAME=127.0.0.1 DATA_DIR="$TMPDIR/check-data"
          "$out/bin/9router-standalone" > "$TMPDIR/9router.log" 2>&1 &
          pid=$!
          trap 'kill "$pid" 2>/dev/null || true' EXIT
          for i in $(seq 1 30); do
            if curl -fsS --max-time 2 http://127.0.0.1:20128/api/health &&
               curl -fsS --max-time 2 http://127.0.0.1:20128/v1/models >/dev/null; then
              kill "$pid"
              wait "$pid" || true
              trap - EXIT
              runHook postInstallCheck
              exit 0
            fi
            sleep 1
          done
          cat "$TMPDIR/9router.log"
          exit 1
        '';
      };
    in {
      packages.${system}.default = gateway;
      hydraJobs.gateway = gateway;
    };
}
