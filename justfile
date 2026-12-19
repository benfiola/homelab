set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

# install tool dependencies (run once, or after tools/package-lock.json changes)
install:
    npm ci --prefix tools

# typecheck and test everything in tools/
check:
    npm run --prefix tools check

# render apps/ into ./out (the layout flux reads from the manifests repo): just build --out out
build *args:
    node tools/build.ts {{ args }}

# the cluster's nodes (see tools/talos.ts): just talos config samoyed
talos *args:
    node tools/talos.ts {{ args }}

# the network devices (see tools/network.ts): just network render
network *args:
    node tools/network.ts {{ args }}

# rclone over the encrypted assets (see tools/assets.ts): just assets (the web GUI), or just assets lsf assets:llama-cpp
assets *args:
    node tools/assets.ts {{ args }}

# the secrets this machine holds (see tools/secrets.ts): just secrets pull
secrets *args:
    node tools/secrets.ts {{ args }}

# the homelab CA, and the certificates it signs (see tools/certs.ts): just certs sign
certs *args:
    node tools/certs.ts {{ args }}

# the registry on the NAS: its configuration, and the tokens that publish to it (see tools/registry.ts): just registry config
registry *args:
    node tools/registry.ts {{ args }}

# ready this machine for the cluster: pull secrets, write the talos and kube config (see tools/init.ts)
init *args:
    node tools/init.ts {{ args }}

# first-boot sequence for a new cluster (see bootstrap.yaml): just bootstrap --dry-run
bootstrap *args:
    node tools/bootstrap.ts {{ args }}

# the pinned tools (see tools/pins.ts): just pins set kubectl 1.36.6
pins *args:
    node tools/pins.ts {{ args }}
