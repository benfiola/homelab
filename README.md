<p style="text-align:center">
<i>Infrastructure-as-code for a cluster-in-closet.</i>
</p>

---

## Setup

The toolchain comes from a [nix](https://nixos.org) dev shell: open the devcontainer, or run `nix develop`. Run everything from the repo root; [just](https://just.systems) lists the commands.

Once per machine (the devcontainer installs dependencies itself):

```sh
just install
just secrets login    # asks for a Bitwarden access token
just init             # pulls the secrets, then writes the talos and kube configuration
```

| Path             | What is in it                                                   |
| ---------------- | --------------------------------------------------------------- |
| `apps/`          | one directory per app: what to deploy, and the network it needs |
| `talos/`         | the cluster, its nodes, and their profiles                      |
| `network/`       | the router, switches, access points and WireGuard clients       |
| `bootstrap.yaml` | the order a new cluster is brought up in                        |
| `pins.json`      | the tools the dev shell pins (`kubectl`, `talosctl`, ...)       |

## Secrets

Secrets live in Bitwarden Secrets Manager. This machine keeps a copy in `~/.homelab`.

### Pull secrets and client configuration

`just init` pulls homelab secrets, then writes `~/.talos/config` and `~/.kube/config` from them. The kubeconfig needs the cluster to be reachable: if it isn't, `init` gives up after 30 seconds and can be run again. The devcontainer runs this automatically when it is created.

`just secrets pull [name...]` pulls the secrets alone.

### Save a secret to Bitwarden

Push a secret after changing it, or after generating it for a new cluster. It is created if Bitwarden doesn't have it yet.

```sh
just secrets push talos
```

### Certificates

`just certs` manages the homelab CA: one root that devices trust, which signs the certificates for hosts that can't get one from the cluster. The CA is a secret of its own, `ca` (`~/.homelab/ca.yaml`), which the cluster reads too. The CA lasts to 2037, but the certificates it signs last 800 days, as macOS accepts no more than 825: sign and install them again before `just certs status` says they expire.

```sh
just certs ca                  # make the CA (once), then: just secrets push ca
just certs show > ca.crt       # the certificate to install on devices that should trust it
just certs sign                # sign certificates for the hosts in tools/lib/certs/hosts.ts, into out/certs
just certs status              # when the CA and the signed certificates expire
```

### Registry

`just registry` is for the zot registry that runs on the NAS. Anyone may pull from it, and each publish user pushes only to the repositories under its own path (`homelab-images` to `registry.fiola.dev:9500/homelab/images/*`).

```sh
just registry config               # print zot's config.json
just registry token                # make new tokens, each with its htpasswd entry
```

Add a user and its path for each repository that builds images in `tools/lib/registry/users.ts`. Tokens are not kept: `token` prints each once, with its htpasswd entry: the token is for the repository's CI, and the entry is for the NAS. A lost token is replaced by making a new one. Retention only logs what it would remove until `config` is run with `--enforce-retention`.

## Apps

### Add or change an app

An app is a directory of `apps/` with an `app.ts`: `app` says what to deploy, and `network` says what it may talk to.

```ts
// apps/descheduler/app.ts
export const app: AppFunction = async (h) => {
  const ns = h.namespace();
  const chart = await ns.helm(
    "https://kubernetes-sigs.github.io/descheduler/descheduler?version=0.37.0",
    { values: { kind: "Deployment" } },
  );
  chart.find("Deployment", "descheduler").vpa();
};
```

Everything is created through the namespace (`ns.helm`, `ns.deployment`, `ns.httpRoute`, ...). A workload made there, or found in a chart with `find`, has its own helpers, like `vpa()`, `podMonitor()` and `volumeBackup()`.

Render every app into `out/apps`, the layout Flux reads from the manifests repository, and see what it would change in the cluster:

```sh
just build
flux diff kustomization descheduler --path out/apps/descheduler
```

### Browse and change the assets

`just assets` runs rclone on the encrypted assets in Backblaze: `assets:` is the bucket, with a folder for each app, and `raw:` is Backblaze as it is.

```sh
just assets lsf assets:llama-cpp
just assets copy ./model.gguf assets:llama-cpp
just assets moveto assets:llama-cpp/model.gguf assets:llama-cpp/model-v2.gguf
just assets lsf raw:homelab-assets-698966/llama-cpp   # the encrypted names
```

With no arguments it starts rclone's web GUI instead, on port 5580 (`--port` or `ASSETS_PORT` picks another, and its API takes the next one). Open the login link it prints.

### Change how Flux deploys an app

Every app gets a Flux Kustomization. Export `flux` from `app.ts` to make it wait for other apps, or set it to `false` to disable the app, which deletes what Flux deployed.

```ts
export const flux = { dependsOn: ["cert-manager"] };
```

### Allow a connection between apps

Network policies come from each app's `export const network`: declare the app's pods as a subject, then each `to` or `from` line allows a connection at both ends.

```ts
// apps/descheduler/app.ts
export const network: NetworkFunction = (n) => {
  const descheduler = n.subject(
    "descheduler",
    pod("descheduler", "descheduler"),
  );

  descheduler.to(n.kubeApiServer, tcp(6443));
  n.host.to(descheduler, tcp(10258));
};
```

To reach another app's pods, refer to the subject it declares with `n.ref`. The app that starts the connection declares it.

```ts
// apps/mosquitto/app.ts
n.subject("mosquitto", pod("mosquitto", "mosquitto"));

// apps/home-assistant/app.ts
homeAssistant.to(n.ref("mosquitto"), tcp(1883));
```

## Operations

### Troubleshoot network policies

Hubble shows what Cilium allows and drops.

```sh
hubble observe --server tls://flows.fiola.dev --verdict DROPPED --from-pod my-namespace/my-pod
hubble observe --server tls://flows.fiola.dev --to-namespace my-namespace --follow --print-policy-names
```

### Restore a volume from backup

volsync backs volumes up to cloud storage. To restore, annotate the `PersistentVolumeClaim`. `""` restores the latest snapshot, a number restores that many snapshots ago, and an RFC 3339 time restores the snapshot at that time.

```yaml
metadata:
  annotations:
    pvc-restore.homelab-images.benfiola.com/restore: ""
```

### Update a dependency

Renovate opens a pull request once you tick its box in the Dependency Dashboard issue on [GitHub](https://github.com/benfiola/homelab/issues). Pinned tools also carry download hashes Renovate can't compute, so refresh them on its branch:

```sh
just pins set kubectl <version>    # set a version, and refresh its hashes
just pins refresh                  # refresh every hash, after Renovate bumps a version
just pins check                    # fail if any hash is out of date
```

### Add a tool to the dev shell

- **Any version will do** (`k9s`, `vim`, ...): add it to `packages` in `flake.nix` (find its name on [search.nixos.org](https://search.nixos.org/packages), `unstable` channel).
- **A specific version is needed** (`kubectl`, `talosctl`, ...): pin it in `pins.json` (see above).

To see which version a nixpkgs tool gets:

```sh
nix eval --inputs-from . --raw nixpkgs#vim.version    # locked nixpkgs
nix develop -c vim --version                          # dev shell
```

Update all tools in the nix flake:

```sh
nix flake update
```

## Cluster

### Build a new cluster

Image the nodes, apply their configuration, bootstrap the control plane, then bring up the apps. Their configuration trusts the homelab CA for `registry.fiola.dev`, so `just secrets pull ca` first (the CA's certificate is added when the configuration is rendered). The cluster's secrets bundle is generated once: save it to Bitwarden before relying on it, as losing it means losing access to the cluster.

```sh
just secrets login                                       # first, so ~/.homelab exists
talosctl gen secrets --output-file ~/.homelab/talos.yaml
just secrets push talos
just talos images <version>                  # installer images; write the ISO to a USB drive and boot each node
just talos client-config > ~/.talos/config
just talos apply --insecure                 # every enabled node, still in maintenance mode
just talos ctl -n samoyed bootstrap         # waits until a CNI is deployed
just talos ctl -n samoyed kubeconfig
just build
just bootstrap                      # crds, network policies, cilium, flux
```

Flux is bootstrapped from the manifests repository on Forgejo (`git.fiola.dev/homelab/manifests`), with the Forgejo token in `~/.homelab/flux-git-token` unless `FLUX_GIT_TOKEN` is set. The token needs `write:repository`, and is only used to run the bootstrap: Flux itself reads with a read-only deploy key. Forgejo runs in the cluster that Flux deploys, so a cluster with nothing in it has no Forgejo to read from. External Secrets is bootstrapped with the Bitwarden token `~/.homelab/eso-bws-token` unless `ESO_BWS_TOKEN` is set.

`just bootstrap --dry-run` prints the steps without running them, and `--from <stage>` resumes after a failure.

### Add a node

Define the node in `talos/nodes.yaml`, and give it a DHCP reservation and a DNS record as a host in `network/network.yaml`. Boot it from the installer image until it is in maintenance mode, then apply its configuration. `--insecure` only works the first time.

```sh
just talos apply new-node --insecure
just talos ctl -n new-node dashboard
kubectl get nodes
```

### Reset a node

This removes all data and configuration. Add `--graceful=false` when resetting every control-plane node, since Talos can't drain them.

```sh
just talos ctl -n node-1,node-2 reset --reboot --system-labels-to-wipe=EPHEMERAL,STATE
```

### Recover etcd from a snapshot

The `etcd-backup` app snapshots etcd every night, and volsync stores it in Backblaze under `/etcd-backup/snapshots`. With etcd down there is no API to create a PVC, so volsync and pvc-restore can't be used: fetch the snapshot with restic instead. The Backblaze key and restic password are volsync's secrets in Bitwarden (`backblaze-application-key-id`, `backblaze-application-key`, `restic-password`). restic isn't in the dev shell (`nix-shell -p restic`).

```sh
export B2_ACCOUNT_ID=… B2_ACCOUNT_KEY=… RESTIC_PASSWORD=…
restic -r b2:homelab-volsync-697438:/etcd-backup/snapshots restore latest --target ./etcd
```

If samoyed is up but etcd isn't, wipe its ephemeral partition. If the node is gone, rebuild it as in [Build a new cluster](#build-a-new-cluster), with the same secrets bundle, but stop before `bootstrap`. Then bootstrap from the snapshot:

```sh
just talos ctl -n samoyed reset --graceful=false --reboot --system-labels-to-wipe=EPHEMERAL
just talos ctl -n samoyed bootstrap --recover-from=./etcd/etcd.snapshot
```

The cluster returns to the state at the snapshot, up to a day old. LINSTOR keeps its database in etcd, so volumes created since then exist on disk but LINSTOR doesn't know them. A snapshot holds every Secret in the cluster: delete `./etcd` afterwards.

### Change cluster or node configuration

Edit `talos/`, check what a node would get, and apply it to the nodes you name (or all enabled ones). This does not upgrade Talos or Kubernetes.

| Path                        | What it holds                                         |
| --------------------------- | ----------------------------------------------------- |
| `cluster.yaml`              | the cluster's name, endpoint and Kubernetes version   |
| `nodes.yaml`                | each node's role, profile and network interface       |
| `profiles/<profile>.yaml`   | a kind of machine: its disks and installer image      |
| `config/all/`               | machine configuration documents for every node        |
| `config/role/<role>/`       | ...for the nodes of a role (`controlplane`, `worker`) |
| `config/profile/<profile>/` | ...for the nodes of a profile                         |

Merge order: `talosctl gen config` output, `config/all/`, `config/role/<role>/`, `config/profile/<profile>/`, then the node's hostname, interface and volumes. Documents match by `apiVersion`, `kind` and `name`; files apply in name order. `$patch: delete` removes a document or key.

```sh
just talos config samoyed
just talos apply samoyed
```

Some changes (kernel modules, `SecurityProfileConfig`) need a [reboot](#reboot-a-node).

### Reboot a node

One node at a time. Drain first: otherwise shutdown stops the LINSTOR satellite under in-use volumes, DRBD suspends I/O, and the node hangs until power-cycled. The Kubernetes API is down while samoyed reboots.

```sh
linstor() { kubectl -n piraeus-operator exec deploy/linstor-controller -- linstor "$@"; }

linstor resource list    # all UpToDate
kubectl drain chihuahua --ignore-daemonsets --delete-emptydir-data
linstor resource list    # nothing InUse on chihuahua
just talos ctl -n chihuahua reboot --wait
kubectl uncordon chihuahua
linstor resource list    # wait for resync before the next node
```

### Upgrade Kubernetes

Set `kubernetes` in `talos/cluster.yaml`, and keep `kubectl` in step (a test checks they agree).

```sh
just pins set kubectl <version>
just talos ctl -n samoyed upgrade-k8s
```

### Upgrade Talos

Register the new version's images, put each profile's installer image in `talos/profiles/`, and pin `talosctl`.

```sh
just talos images <version>
just pins set talosctl <version>
```

Then upgrade each node, control plane first, following [reboot a node](#reboot-a-node) with `upgrade` for `reboot`. Cancelling the command doesn't cancel the upgrade.

```sh
just talos ctl -n chihuahua upgrade --wait    # the image comes from the node's profile
```

## Network

The router, access points and switches are factory-reset, then configured from scratch. Edit `network/network.yaml` (VLANs, hosts, WireGuard, devices) and `network/scripts/`.

### Render configuration

Write every device's file (or only those you name) to `out/network`, replacing what is there. The secrets come from `~/.homelab/network.yaml`, and end up in the files, so `out/` is git-ignored.

The router and the access points get a certificate for their web interface, which `just certs sign` writes to `out/certs`: sign before rendering.

```sh
just network list
just network render
just network render router.rsc
```

### Add a host

A host is a DHCP reservation, and optionally DNS records (`dns: [dev, lan]` for `<name>.fiola.dev` and `<name>.fiola.lan`), firewall allowances and a BGP peer. Add it under `hosts:` in `network/network.yaml`, then apply the router.

```yaml
- { vlan: iot, ip: 15, name: new-camera, mac: AA:BB:CC:DD:EE:FF, dns: [dev] }
```

### Apply to the router

Applying resets the router and loads the script. Add `--dry-run` to see what would be run, and omit `--reset` to only copy the script. Afterwards, log in as `admin` and set a password.

```sh
just network apply router.rsc --address <router> --reset
```

### Apply to an access point

Factory-reset the access point (`firstboot && reboot`) and connect to one of its LAN ports: it answers at `192.168.1.1` as `root`, with no password. Afterwards, set the admin password in the web UI and reboot it.

```sh
just network apply office.ap.sh --address 192.168.1.1
```

### Apply to a switch

Factory-reset the switch (hold the reset button while powering it on), set your interface to `192.168.1.2/24`, and apply. Only what differs is written. `dump` prints a switch's current configuration.

```sh
just network apply core.switch.yaml --address 192.168.1.1 --dry-run
just network apply core.switch.yaml --address 192.168.1.1
just network dump <address>
```

### Add a WireGuard client

Add the device under `clients:` with its address in each interface, apply the router so it has the peer, and import the rendered file into the client.

```yaml
new-phone: { personal: 6 }
```

```sh
just network render wireguard.new-phone.conf
```

## Development

### Type check and test

The tools in `tools/` and every `apps/*/app.ts` are TypeScript that node runs directly. `just check` typechecks them all, then runs the tests.

```sh
just check
```
