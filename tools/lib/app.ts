import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crdsApp, fluxDeclaration, listApps, networkFunction } from "./apps.ts";
import { helmImage, images } from "./images.ts";
import {
  assetKeys,
  assetsApp,
  assetsBucket,
  assetsPath,
  assetsSyncGroup,
  assetsSyncScript,
  type SyncAssetsOptions,
} from "./k8s/assets.ts";
import { editor, type Editor } from "./k8s/edit.ts";
import { podLabel } from "./k8s/labels.ts";
import type { FluxDeclaration } from "./k8s/flux.ts";
import {
  bucketSyncPolicy,
  garageBucket,
  garageCluster,
  garageEndpoint,
  garageKey,
  garageReferenceGrant,
  type GarageBucketOptions,
  type GarageKey,
  type GarageKeyOptions,
} from "./k8s/garage.ts";
import { podMonitor, Service, type MonitorOptions } from "./k8s/monitoring.ts";
import type { NetworkFunction } from "./k8s/network-policy.ts";
import {
  GrpcRoute,
  HttpRoute,
  gatewayPolicy,
  internalGateway,
  internalGatewayIp,
  tcpRoute,
  udpRoute,
  type GatewayRef,
  type InternalGateway,
  type Target as RouteTarget,
} from "./k8s/gateway.ts";
import {
  appSecrets,
  appTemplatedSecrets,
  bucketSyncKeys,
  esoNamespace,
  generatedExternalSecret,
  generatedPassword,
  generatedKey,
  pushStore,
  secretKeys,
  secretRef,
  type EntryName,
  type SecretEntry,
  type StringOptions,
  type SecretKeys,
} from "./k8s/secrets.ts";
import { nasVolume } from "./k8s/storage.ts";
import { volsyncBackup, type VolsyncBackupOptions } from "./k8s/volsync.ts";
import {
  probes,
  securityContext,
  vpa,
  Workload,
  type CronJobOptions,
  type PvcOptions,
  type PvcRef,
  type ProbesOptions,
  type ProbeTarget,
  type SecurityContextOptions,
  type VpaOptions,
  type VpaTarget,
  type WorkloadKind,
  type WorkloadOptions,
} from "./k8s/workload.ts";
import { stampNamespace } from "./object.ts";
import { helm, parseChartUrl } from "./sources/helm.ts";
import { jsonnet } from "./sources/jsonnet.ts";
import { kustomize } from "./sources/kustomize.ts";
import { manifest, remoteText } from "./sources/manifest.ts";

type Obj = Record<string, any>;

export type { Service } from "./k8s/monitoring.ts";
export type { Env, Workload } from "./k8s/workload.ts";

export interface ConfigMapOptions {
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

export interface KustomizeSourceOptions {
  // added to every object, and to the selectors and pod templates that match them
  labels?: Record<string, string>;
}

export interface HelmSourceOptions {
  // defaults to the chart's name
  release?: string;
  values?: Obj;
  // include the chart's crds (default true)
  crds?: boolean;
  kubeVersion?: string;
}

// what an app's `h` offers: the App without the machinery its namespaces and the build use
export type AppHelpers = Omit<
  App,
  "dir" | "track" | "push" | "grantGarage" | "jsonnet" | "objects"
>;

// the type of an app's exported `app`; it types `h`
export type AppFunction = (h: AppHelpers) => void | Promise<void>;

type Resource = Obj | Workload | HttpRoute | GrpcRoute;

// the handle an app's `app.ts` receives: constants and utilities that apply across every
// namespace. everything that creates a resource lives on `Namespace` instead (see `namespace()`)
export class App {
  readonly app: string;
  readonly dir: string;

  // every app, the generated crds app included, by name
  get apps(): string[] {
    return [...listApps(dirname(this.dir)), crdsApp].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  // the app's `export const flux`, if any
  fluxDeclaration(app: string): Promise<FluxDeclaration | undefined> {
    return fluxDeclaration(dirname(this.dir), app);
  }

  // the app's `export const network`, if any
  networkFunction(app: string): Promise<NetworkFunction | undefined> {
    return networkFunction(dirname(this.dir), app);
  }

  // a hostAliases entry for the internal gateway of `app`
  internalHost(app: string, ...hostnames: string[]) {
    return { ip: internalGatewayIp(app), hostnames };
  }

  readonly images = images;
  readonly helmImage = helmImage;
  readonly timezone = "America/Los_Angeles";

  // everything added, with the namespace it was added for
  private readonly resources: { resource: Resource; namespace: string }[] = [];
  private readonly hooks: ((e: Editor) => void)[] = [];
  private readonly pushStores = new Set<string>();
  private readonly pushed = new Set<string>();
  private readonly generated = new Map<string, string>();
  private readonly garageGrants = new Map<string, Obj>();

  constructor(app: string, dir: string) {
    this.app = app;
    this.dir = dir;
  }

  // restricted security contexts, the default for workloads
  securityContext(opts?: SecurityContextOptions) {
    return securityContext(opts);
  }

  probes(target: ProbeTarget, opts?: ProbesOptions) {
    return probes(target, opts);
  }

  // declares a Namespace (the app's own, or another by `name`) and returns the handle everything
  // else is created through. `privileged` lifts pod security admission, for apps needing host
  // access; `external` skips declaring it, for a namespace another app already owns
  namespace(
    opts: { name?: string; privileged?: boolean; external?: boolean } = {},
  ): Namespace {
    const name = opts.name ?? this.app;
    if (!opts.external) {
      this.track(
        {
          apiVersion: "v1",
          kind: "Namespace",
          metadata: {
            name,
            ...(opts.privileged && {
              labels: { "pod-security.kubernetes.io/enforce": "privileged" },
            }),
          },
        },
        name,
      );
    }
    return new Namespace(this, name);
  }

  // queues something to build when the app finishes, in `namespace`. not part of the api an
  // app.ts uses directly: `Namespace`'s methods call this on the app's behalf
  track(resource: Resource, namespace: string): void {
    this.resources.push({ resource, namespace });
  }

  // the objects that push Secrets into a namespace, and the store they push through (one per
  // namespace)
  push(namespace: string, objects: Obj[]): void {
    for (const { metadata } of objects) {
      if (this.pushed.has(metadata.name)) {
        throw new Error(
          `${this.app} pushes the Secret behind ${metadata.name} twice: give each Secret a name of its own`,
        );
      }
      this.pushed.add(metadata.name);
    }
    if (!this.pushStores.has(namespace)) {
      this.pushStores.add(namespace);
      this.track(pushStore(namespace), namespace);
    }
    objects.forEach((object) => this.track(object, namespace));
  }

  // lets a namespace's garage resources of `kind` reference the cluster: one grant per namespace,
  // widened as kinds are added, and named for the app too, so apps sharing a namespace don't share one
  grantGarage(namespace: string, kind: string): void {
    if (namespace === garageCluster.namespace) {
      return;
    }
    let grant = this.garageGrants.get(namespace);
    if (!grant) {
      grant = garageReferenceGrant(namespace, this.app);
      this.garageGrants.set(namespace, grant);
      this.track(grant, garageCluster.namespace);
    }
    if (!grant.spec.from.some((f: Obj) => f.kind === kind)) {
      grant.spec.from.push({ kind, namespace });
    }
  }

  // the data of a jsonnet file of the app's directory (with its jsonnetfile.json libraries)
  jsonnet(file: string): Promise<any> {
    return jsonnet(file, this.dir);
  }

  // edits the built objects once the app is complete, whichever way they were made. the editor
  // fails when it finds nothing, so that a changed upstream is noticed
  postRender(hook: (e: Editor) => void): this {
    this.hooks.push(hook);
    return this;
  }

  // refers to a key of the app's secrets, inside a `templatedSecrets` template
  secretRef(key: string): string {
    return secretRef(key, this.app);
  }

  // generates a string once, as a key of the app's section of the `apps` secret. asking again
  // for the same string changes nothing, unless its options differ
  stringSecret(name: string, opts: StringOptions = {}): void {
    const key = generatedKey(this.app, name);
    const options = JSON.stringify(opts);
    const existing = this.generated.get(key);
    if (existing === undefined) {
      this.generated.set(key, options);
      this.track(generatedPassword(this.app, name, opts), esoNamespace);
      this.track(generatedExternalSecret(this.app, name), esoNamespace);
    } else if (existing !== options) {
      throw new Error(
        `${this.app} generates ${name} twice, with different options: ${existing} and ${options}`,
      );
    }
  }

  // the contents of files in the app's directory, keyed by file name
  files(...names: string[]): Record<string, string> {
    return Object.fromEntries(
      names.map((name) => [name, readFileSync(join(this.dir, name), "utf-8")]),
    );
  }

  // the text at a url, downloaded once and cached. the url must be pinned (a tag or a commit), as
  // what it holds is never refetched
  fetch(url: string): Promise<string> {
    return remoteText(url);
  }

  // what the app publishes: everything it created, in creation order, after the post-render hooks
  objects(): Obj[] {
    const objects = this.resources
      .map(({ resource, namespace }) => {
        const built = build(resource);
        // a copy, so that hooks never change what was added, or accumulate over repeated calls
        return stampNamespace(structuredClone(built), namespace);
      })
      .flat();

    validate(join(this.dir, "app.ts"), objects);

    const e = editor(objects);
    for (const hook of this.hooks) {
      try {
        hook(e);
      } catch (error: any) {
        throw new Error(`${this.app}: ${error.message}`);
      }
    }
    return tidy(objects);
  }
}

// a namespace an app declared (see `App.namespace`): everything created through it lands here.
// its name is what gets stamped onto every object it creates - there is no other default
export class Namespace {
  readonly name: string;
  private readonly app: App;
  private gateway?: InternalGateway;

  constructor(app: App, name: string) {
    this.app = app;
    this.name = name;
  }

  // the data of a jsonnet file of the app's directory (with its jsonnetfile.json libraries)
  jsonnet(file: string): Promise<any> {
    return this.app.jsonnet(file);
  }

  add(...objects: Obj[]): this {
    objects.forEach((object) => this.app.track(object, this.name));
    return this;
  }

  // adds the objects of a helm chart: `<repository url>/<chart>?version=<version>` (see
  // parseChartUrl); the handle finds its workloads and services. await it: `await ns.helm(chart)`
  async helm(chart: string, opts: HelmSourceOptions = {}): Promise<Source> {
    // objects the chart leaves without a namespace are given the one it was rendered for
    const objects = stampNamespace(
      await helm({ ...parseChartUrl(chart), ...opts }, this.name),
      this.name,
    );
    this.add(...objects);
    return new Source(objects, this);
  }

  // adds the objects of a manifest: a url, or a path relative to the app's directory; the
  // handle finds its workloads and services. await it: `await ns.manifest(source)`
  async manifest(source: string): Promise<Source> {
    const objects = stampNamespace(
      await manifest(source, this.app.dir),
      this.name,
    );
    this.add(...objects);
    return new Source(objects, this);
  }

  // adds the objects of an upstream kustomize overlay (a git url), or of a manifest at a url
  // that needs changing; the handle finds its workloads and services. await it:
  // `await ns.kustomize(source)`
  async kustomize(
    source: string,
    opts: KustomizeSourceOptions = {},
  ): Promise<Source> {
    const objects = stampNamespace(
      await kustomize(source, { namespace: this.name, labels: opts.labels }),
      this.name,
    );
    this.add(...objects);
    return new Source(objects, this);
  }

  private workload(
    kind: WorkloadKind,
    name: string,
    opts: WorkloadOptions & Partial<CronJobOptions> = {},
  ) {
    const workload = new NamespaceWorkload(this, kind, name, opts);
    this.app.track(workload, this.name);
    return workload;
  }

  statefulSet(name: string, opts?: WorkloadOptions) {
    return this.workload("StatefulSet", name, opts);
  }

  deployment(name: string, opts?: WorkloadOptions) {
    return this.workload("Deployment", name, opts);
  }

  daemonSet(name: string, opts?: WorkloadOptions) {
    return this.workload("DaemonSet", name, opts);
  }

  cronJob(name: string, opts: WorkloadOptions & CronJobOptions) {
    return this.workload("CronJob", name, opts);
  }

  // a PVC of its own, for a workload that can't make one (only a StatefulSet does). mount it with
  // `{ pvc: <what this returns> }`. `block` makes it a raw block device, which a container
  // takes through `volumeDevices` rather than `volumeMounts`
  pvc(name: string, opts: PvcOptions): PvcRef {
    this.add({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: opts.storageClass,
        ...(opts.block && { volumeMode: "Block" }),
        resources: { requests: { storage: opts.size } },
      },
    });
    return opts.block ? { name, block: true } : { name };
  }

  // for the routes below; one to a namespace
  internalGateway(): InternalGateway {
    if (this.gateway) {
      throw new Error(`${this.name} already has an internal gateway`);
    }
    this.gateway = { name: this.name, namespace: this.name };
    this.app.track(internalGateway(this.gateway), this.name);
    this.app.track(gatewayPolicy(this.name), this.name);
    return this.gateway;
  }

  // an https route (with its listener); add where it sends traffic with `.match()`
  httpRoute(gateway: GatewayRef, hostname: string) {
    const route = new HttpRoute(gateway, hostname);
    this.app.track(route, this.name);
    return route;
  }

  grpcRoute(
    gateway: GatewayRef,
    hostname: string,
    opts: { timeout?: string } = {},
  ) {
    const route = new GrpcRoute(gateway, hostname, opts);
    this.app.track(route, this.name);
    return route;
  }

  tcpRoute(
    gateway: GatewayRef,
    hostname: string,
    fromPort: number,
    to: RouteTarget,
    toPort: number,
  ): this {
    tcpRoute(gateway, hostname, fromPort, to, toPort).forEach((object) =>
      this.app.track(object, this.name),
    );
    return this;
  }

  udpRoute(
    gateway: GatewayRef,
    hostname: string,
    fromPort: number,
    to: RouteTarget,
    toPort: number,
  ): this {
    udpRoute(gateway, hostname, fromPort, to, toPort).forEach((object) =>
      this.app.track(object, this.name),
    );
    return this;
  }

  // scrapes pods there is no Workload for (an operator's, say): those labelled `selector`, on the
  // container port named `port`. a workload made here, or found in a source, has its own `podMonitor`
  podMonitor(
    name: string,
    selector: Record<string, string>,
    port: string,
    opts?: MonitorOptions,
  ): this {
    return this.add(podMonitor(name, selector, port, opts));
  }

  // autoscales something there's no handle for (an operator's workload, a custom resource): a
  // workload made here, or found in a source, has its own `vpa()`
  vpa(target: VpaTarget, opts?: VpaOptions): this {
    return this.add(vpa(target, opts));
  }

  // a Secret holding keys of the `apps` secret (see `SecretEntry`), and the handle to read its keys
  // through. `from` is the section plain names are read from
  secrets<const E extends readonly SecretEntry[]>(
    name: string,
    entries: E,
    opts: { from?: string } = {},
  ): SecretKeys<EntryName<E[number]>> {
    this.app.push(
      this.name,
      appSecrets(this.app.app, name, entries, {
        ...opts,
        namespace: this.name,
      }),
    );
    return secretKeys(
      name,
      entries.map((e) =>
        typeof e === "string" ? e : (e.as ?? e.key),
      ) as EntryName<E[number]>[],
    );
  }

  // the same, with the Secret's keys built from templates
  templatedSecrets<K extends string>(
    name: string,
    templates: Record<K, string>,
  ): SecretKeys<K> {
    this.app.push(
      this.name,
      appTemplatedSecrets(this.app.app, name, templates, {
        namespace: this.name,
      }),
    );
    return secretKeys(name, Object.keys(templates) as K[]);
  }

  configMap(
    name: string,
    data: Record<string, string>,
    opts: ConfigMapOptions = {},
  ): Obj {
    const { labels, annotations } = opts;
    const object = {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name,
        ...(labels && { labels }),
        ...(annotations && { annotations }),
      },
      data,
    };
    this.app.track(object, this.name);
    return object;
  }

  // a share on the nas: a PersistentVolume and its claim. mount it with
  // `{ pvc: <what this returns> }`
  nasVolume(name: string): PvcRef {
    nasVolume(name).forEach((object) => this.app.track(object, this.name));
    return { name };
  }

  // what `workload.syncAssets` adds: the credentials and script (once per workload), and a
  // container that syncs. `index` counts the workload's calls
  syncAssets(
    workload: Workload,
    volume: string,
    opts: SyncAssetsOptions,
    index: number,
  ): void {
    const name = `${workload.name}-assets`;
    const to = assetsPath("to", opts.to ?? "");
    const from = assetsPath("from", opts.from ?? this.app.app);
    if (from === "") {
      throw new Error(`${name}: from is the whole bucket: name a folder of it`);
    }
    const files = (opts.files ?? []).map((f) => assetsPath("file", f));
    if (opts.files && files.length === 0) {
      throw new Error(
        `${name}: files is empty: leave it out to copy everything`,
      );
    }

    // the Secret, script and label are the workload's, whatever the number of calls
    const secret = secretKeys(name, assetKeys);
    if (index === 0) {
      this.secrets(name, assetKeys, { from: assetsApp });
      this.configMap(name, { "sync-assets.sh": assetsSyncScript() });
      workload
        .addPodLabels(podLabel(assetsSyncGroup))
        .addVolume("assets-sync", { configMap: name });
    }

    workload.addInitContainer(
      index === 0 ? "sync-assets" : `sync-assets-${index + 1}`,
      {
        image: this.app.images.toolbox,
        args: ["bash", "/assets-sync/sync-assets.sh"],
        env: {
          SOURCE: assetsBucket,
          FROM: from,
          RCLONE_CONFIG_SOURCE_ACCOUNT: secret.key(
            "backblaze-application-key-id",
          ),
          RCLONE_CONFIG_SOURCE_KEY: secret.key("backblaze-application-key"),
          ENCRYPTION_KEY: secret.key("encryption-key"),
          DATA_DIR: `/volume/${to}`.replace(/\/$/, ""),
          ...(files.length > 0 && { FILES: files.join("\n") }),
        },
        volumeMounts: { [volume]: "/volume", "assets-sync": "/assets-sync" },
      },
    );
  }

  // backs up a PVC, by name, to backblaze with the credentials in volsync's section of the `apps`
  // file. a workload's own `volumeBackup` names its PVCs, and runs as its pods' user
  volumeBackup(pvc: string, opts: VolsyncBackupOptions = {}): this {
    const { secret, source } = volsyncBackup(pvc, this.name, opts);
    this.app.push(
      this.name,
      appTemplatedSecrets(this.app.app, secret.name, secret.templates, {
        namespace: this.name,
      }),
    );
    this.app.track(source, this.name);
    return this;
  }

  // a garage access key; unless imported it is generated into a Secret named `garage-key-garage-<name>`
  garageKey(name: string, opts: GarageKeyOptions = {}): GarageKey {
    const key = garageKey(name, opts);
    this.app.track(key.object, this.name);
    this.app.grantGarage(this.name, key.object.kind);
    return key;
  }

  // a garage bucket: `owners` own it, and `opts` grant other keys read-write or read-only access
  garageBucket(
    name: string,
    owners: GarageKey[],
    opts: GarageBucketOptions = {},
  ): Obj {
    const bucket = garageBucket(name, owners, opts);
    this.app.track(bucket, this.name);
    this.app.grantGarage(this.name, bucket.kind);
    return bucket;
  }

  // serves files synced from backblaze into a garage bucket named after the app (bucket, keys,
  // sync policy, and a read-only rclone server). returns the in-cluster url
  assetsServer(opts: { syncTimeout?: string } = {}): { url: string } {
    const name = `${this.app.app}-assets`;
    const key = garageKey(name);
    const readKey = garageKey(`${name}-read`);
    const bucket = garageBucket(name, [key], { roKeys: [readKey] });
    [key.object, readKey.object, bucket].forEach((o) =>
      this.app.grantGarage(this.name, o.kind),
    );
    const credentials = `bucket-sync-${name}`;

    const objects = [
      key.object,
      readKey.object,
      bucket,
      bucketSyncPolicy({
        bucket: name,
        key,
        source: `homelab-assets-698966/${this.app.app}`,
        credentials,
        syncTimeout: opts.syncTimeout,
      }),
    ];
    objects.forEach((object) => this.app.track(object, this.name));
    // bucket-sync's backblaze credentials are in a section of their own
    this.app.push(
      this.name,
      appSecrets(this.app.app, credentials, bucketSyncKeys, {
        namespace: this.name,
        from: "bucket-sync",
      }),
    );

    const server = this.deployment("assets-server").addContainer("rclone", {
      image: this.app.images.toolbox,
      containerPorts: { http: 8080 },
      cmd: ["rclone"],
      args: ["serve", "http", `source:${name}`, "--addr=:8080"],
      // listing the bucket also proves garage is reachable. liveness is only the socket: restarting
      // rclone wouldn't fix garage
      ...this.app.probes(
        { tcp: { port: 8080 } },
        { ready: { http: { path: "/", port: 8080 } }, startup: false },
      ),
      env: {
        RCLONE_CONFIG_SOURCE_TYPE: "s3",
        RCLONE_CONFIG_SOURCE_PROVIDER: "Other",
        RCLONE_CONFIG_SOURCE_ACCESS_KEY_ID: {
          secretKeyRef: { name: readKey.secret, key: readKey.accessKeyIdKey },
        },
        RCLONE_CONFIG_SOURCE_SECRET_ACCESS_KEY: {
          secretKeyRef: {
            name: readKey.secret,
            key: readKey.secretAccessKeyKey,
          },
        },
        RCLONE_CONFIG_SOURCE_ENDPOINT: garageEndpoint,
        RCLONE_CONFIG_SOURCE_REGION: "garage",
      },
    });
    server.service({ http: 8080 });
    this.vpa(server);

    return { url: `http://assets-server.${this.name}.svc:8080` };
  }
}

// a workload in a namespace, made there or found in one of its sources: what it adds goes to the
// namespace, and the namespace's helpers that concern one workload are on it
export class NamespaceWorkload extends Workload {
  private readonly ns: Namespace;
  private syncs = 0;

  constructor(
    ns: Namespace,
    kind: WorkloadKind,
    name: string,
    opts: WorkloadOptions & Partial<CronJobOptions> = {},
    adopt?: Obj,
  ) {
    super(kind, name, opts, (object) => ns.add(object), adopt);
    this.ns = ns;
  }

  // keeps a directory of a volume's PVC in step with a folder of the assets bucket (`from`, default:
  // the app's own), as the pods start. anything else in that directory is deleted: `to` says which
  // (default: the whole volume). what
  // the pods get is as of their start: delete them to sync again
  syncAssets(volume: string, opts: SyncAssetsOptions = {}): this {
    // a volume that isn't a PVC would download the files on every start
    this.claimName(volume);
    this.ns.syncAssets(this, volume, opts, this.syncs++);
    return this;
  }

  // backs up a volume's PVC (see `claimName`) with volsync. the mover runs as the pods' user unless
  // `opts.securityContext` says otherwise: it must be able to read every file
  volumeBackup(volume: string, opts: VolsyncBackupOptions = {}): this {
    const securityContext = opts.securityContext ?? this.podUser;
    if (!securityContext) {
      throw new Error(
        `${this.kind} ${this.name} doesn't say which user its pods run as: give volumeBackup a securityContext.`,
      );
    }
    this.ns.volumeBackup(this.claimName(volume), { ...opts, securityContext });
    return this;
  }
}

// the objects of a `helm`, `kustomize` or `manifest` call, already added. `find` gives a handle to
// one of its workloads or services, so helpers like `vpa` and the monitors can be called on it
export class Source {
  private readonly objects: Obj[];
  private readonly ns: Namespace;

  constructor(objects: Obj[], ns: Namespace) {
    this.objects = objects;
    this.ns = ns;
  }

  find(kind: WorkloadKind, name: string): NamespaceWorkload;
  find(kind: "Service", name: string): Service;
  find(
    kind: WorkloadKind | "Service",
    name: string,
  ): NamespaceWorkload | Service {
    const obj = editor(this.objects).find({ kind, name });
    return kind === "Service"
      ? new Service(obj, (object) => this.ns.add(object))
      : new NamespaceWorkload(this.ns, kind, name, {}, obj);
  }
}

const build = (resource: Resource): Obj[] => {
  if (
    resource instanceof Workload ||
    resource instanceof HttpRoute ||
    resource instanceof GrpcRoute
  ) {
    return resource.objects();
  }
  return [resource];
};

// what `kubectl apply` needs of an object; `origin` is named in the error
const validate = (origin: string, objects: Obj[]): Obj[] => {
  objects.forEach((obj, i) => {
    for (const field of ["apiVersion", "kind"]) {
      if (typeof obj?.[field] !== "string") {
        throw new Error(`${origin}: object ${i} has no '${field}'`);
      }
    }
    if (typeof obj.metadata?.name !== "string") {
      throw new Error(
        `${origin}: ${obj.kind} (object ${i}) has no 'metadata.name'`,
      );
    }
  });
  return objects;
};

// drops `creationTimestamp: null` (controller-gen, in crds) and empty label and annotation maps (helm)
const tidy = (items: Obj[]): Obj[] =>
  items.map((obj) => {
    if (!obj.metadata) {
      return obj;
    }
    const metadata = { ...obj.metadata };
    if (metadata.creationTimestamp === null) {
      delete metadata.creationTimestamp;
    }
    for (const field of ["annotations", "labels"]) {
      if (metadata[field] && Object.keys(metadata[field]).length === 0) {
        delete metadata[field];
      }
    }
    return { ...obj, metadata };
  });
