{
  description = "hivemind: oh-my-pi plugin that orchestrates omp sessions across repositories (/fleet)";

  # `tack init` populates ./.tack with your pins
  outputs =
    { self, ... }@args:
    let
      inputs = (import ./.tack) { overrides = args.tackOverrides or { }; };
      inherit (inputs) nixpkgs bun;
      inherit (nixpkgs) lib;
      forAllSystems = lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      pkgsFor = system: nixpkgs.legacyPackages.${system} or (import nixpkgs { inherit system; });
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            packages = [
              bun.packages.${system}."1.5.0"
              pkgs.git
              pkgs.tmux
            ];
          };
        }
      );
    };
}
