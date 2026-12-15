{
  description = "9Router standalone gateway";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/ddb397fda8b255035d717e1d2b9170f57a8edfc7";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      rootPackageVersion = (builtins.fromJSON (builtins.readFile ./package.json)).version;
      # npm names the tarball after the CLI package, which is versioned separately.
      cliPackageVersion = (builtins.fromJSON (builtins.readFile ./cli/package.json)).version;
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
          # Keep the directory named node_modules. Node resolves a package to its
          # real store path and looks for siblings in an ancestor called
          # node_modules; wreq-js loads @wreq-js/binding-linux-x64-gnu that way and
          # fails with "Failed to load native module" when the tree sits at $out.
          mkdir -p "$out"
          mv node_modules "$out/node_modules"
        '';
        outputHashMode = "recursive";
        outputHash = "sha256-E8ooj/2+dI3ke6huA8aGPDhsVXzNHgOYLsLoxQq/EKE=";
      };
      cliDependencies = pkgs.stdenvNoCC.mkDerivation {
        name = "9router-cli-dependencies";
        src = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = ./cli/package.json;
        };
        nativeBuildInputs = [ pkgs.bun ];
        dontBuild = true;
        dontFixup = true;
        installPhase = ''
          export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
          cd cli
          # --ignore-scripts: esbuild resolves its binary from the @esbuild/linux-x64
          # optional dependency, so its install script is not needed.
          bun install --ignore-scripts --linker=hoisted --backend=copyfile
          # Keep the directory named node_modules. buildMitm.js requires esbuild from
          # cli/scripts; Node follows cli/node_modules to this real store path and looks
          # for the package's siblings in an ancestor called node_modules.
          mkdir -p "$out"
          mv node_modules "$out/node_modules"
        '';
        outputHashMode = "recursive";
        outputHash = "sha256-Wx5EiZshItO0GxnEni2hJ3/0QKUSa6BfC14dKrWkJeI=";
      };
      interFontPostPatch = ''
        font=$(find ${pkgs.inter}/share/fonts -name InterVariable.ttf -print -quit)
        test -n "$font"
        cp "$font" src/app/InterVariable.ttf
        substituteInPlace src/app/layout.js \
          --replace-fail 'import { Inter } from "next/font/google";' 'import Inter from "next/font/local";' \
          --replace-fail 'subsets: ["latin"],' 'src: "./InterVariable.ttf", weight: "100 900",'
      '';
      gateway = pkgs.stdenvNoCC.mkDerivation {
        pname = "9router-standalone";
        version = rootPackageVersion;
        src = self;
        nativeBuildInputs = [ pkgs.bun pkgs.nodejs_26 pkgs.makeWrapper pkgs.curl ];
        dontStrip = true;
        postPatch = interFontPostPatch;
        buildPhase = ''
          runHook preBuild
          cp -r ${dependencies}/node_modules node_modules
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
          ln -s ${dependencies}/node_modules "$out/lib/node_modules"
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
          # The native TLS client must load from the shipped tree (OpenCode Free,
          # Grok Web and the Claude TLS wire depend on it).
          (cd "$out/lib/9router" && ${pkgs.nodejs_26}/bin/node --input-type=module \
            -e 'const w = await import("wreq-js"); if (typeof w.createSession !== "function") throw new Error("wreq-js has no createSession");')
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
      npmCli = pkgs.stdenvNoCC.mkDerivation rec {
        name = "9router-npm-cli";
        version = rootPackageVersion;
        src = self;
        nativeBuildInputs = [ pkgs.nodejs_22 ];
        postPatch = interFontPostPatch;
        buildPhase = ''
          runHook preBuild
          cp -r ${dependencies}/node_modules node_modules
          chmod -R u+w node_modules
          ln -s ${cliDependencies}/node_modules cli/node_modules
          # The sandbox has no network: Next telemetry, the npm update notifier
          # and the npm registry are all off.
          export NEXT_TELEMETRY_DISABLED=1
          export NPM_CONFIG_UPDATE_NOTIFIER=false
          export NPM_CONFIG_OFFLINE=true
          export DATA_DIR="$TMPDIR/build-data"
          export HOME="$TMPDIR/home"
          mkdir -p "$HOME"
          # The sandbox has no /usr/bin/env, so the `#!/usr/bin/env node` shims
          # npm executes cannot start. Replace each such shim with a shell
          # wrapper that runs the same file with the interpreter from PATH;
          # the package files themselves stay untouched. Only the root tree is
          # wrapped: cli/node_modules is the read-only store path, and the CLI
          # build uses the esbuild module, not its shim.
          for shim in node_modules/.bin/*; do
            [ -L "$shim" ] || continue
            target=$(readlink -f "$shim")
            [ "$(head -c 19 "$target" | tr -d '\0')" = '#!/usr/bin/env node' ] || continue
            rm "$shim"
            printf '#!/bin/sh\nexec node "%s" "$@"\n' "$target" > "$shim"
            chmod +x "$shim"
          done
          node cli/scripts/build-cli.js
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          # npm pack runs no install scripts, so hooks/postinstall.js stays out of the build.
          (cd cli && npm pack --pack-destination "$out")
          runHook postInstall
        '';
        doInstallCheck = true;
        installCheckPhase = ''
          runHook preInstallCheck
          unpacked="$TMPDIR/unpacked"
          mkdir -p "$unpacked"
          tar -xzf "$out/9router-${cliPackageVersion}.tgz" -C "$unpacked"
          test -f "$unpacked/package/cli.js"
          echo "cli.js: $(wc -c < "$unpacked/package/cli.js") bytes"
          for runtime_file in server.js custom-server.js; do
            test -f "$unpacked/package/app/$runtime_file"
            echo "standalone runtime: app/$runtime_file"
          done
          packed_name=$(node -p 'require(process.argv[1]).name' "$unpacked/package/package.json")
          packed_version=$(node -p 'require(process.argv[1]).version' "$unpacked/package/package.json")
          echo "package.json: name=$packed_name version=$packed_version"
          test "$packed_name" = 9router
          test "$packed_version" = "${cliPackageVersion}"
          for artifact in app/api/v1/chat/completions/route.js app/api/v1/messages/route.js; do
            test -f "$unpacked/package/app/.next-cli-build/server/$artifact"
            echo "Next server artifact: $artifact"
          done
          mitm_bundle="$unpacked/package/app/src/mitm/server.js"
          test -f "$mitm_bundle"
          echo "MITM bundle: $(wc -c < "$mitm_bundle") bytes"
          for marker in tool_addition ollama-cloud; do
            matches=$(grep -rl -- "$marker" "$unpacked/package/app/.next-cli-build/server" | wc -l || true)
            echo "$marker: $matches server file(s)"
            test "$matches" -gt 0
          done
          # The shim wrappers above point at the build directory; none may ship.
          # Match the wrapper body itself, not the bare path, which build
          # metadata may legitimately record.
          leaked=$(grep -rl -- "exec node \"$NIX_BUILD_TOP" "$unpacked/package" || true)
          if [ -n "$leaked" ]; then
            echo "shim wrapper leaked into the package:"
            echo "$leaked"
            exit 1
          fi
          runHook postInstallCheck
        '';
      };
    in {
      packages.${system}.default = gateway;
      hydraJobs.gateway = gateway;
      hydraJobs.npm-cli = npmCli;
      inherit cliDependencies;
    };
}
