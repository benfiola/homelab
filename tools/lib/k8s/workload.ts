import { compact } from "../object.ts";
import { podMonitor, Service, type MonitorOptions } from "./monitoring.ts";

type Obj = Record<string, any>;

export interface SecurityContextOptions {
  gid?: number;
  uid?: number;
  caps?: string[];
  // a privileged container: it can do anything on its node, so only where the pod is kept away
  // from the node (a vm runtime, see runtimeClassName)
  privileged?: boolean;
}

// restricted security contexts: non-root, no privilege escalation, no capabilities
export const securityContext = (opts: SecurityContextOptions = {}) => {
  const gid = opts.gid ?? 65534;
  const uid = opts.uid ?? 65534;
  const caps = opts.caps ?? [];
  const runAsNonRoot = uid !== 0;
  const privileged = opts.privileged ?? false;

  return {
    pod: {
      fsGroup: gid,
      runAsNonRoot,
      runAsUser: uid,
      runAsGroup: gid,
      seccompProfile: { type: "RuntimeDefault" },
    },
    container: {
      ...(privileged && { privileged }),
      allowPrivilegeEscalation: privileged,
      capabilities: { drop: ["ALL"], add: caps },
      runAsNonRoot,
      runAsUser: uid,
      runAsGroup: gid,
    },
  };
};

type Protocol = "TCP" | "UDP";

// container ports: name -> number, or [number, protocol]
export type Ports = Record<string, number | [number, Protocol]>;

// service ports: name -> port | [port, protocol] | [port, targetPort] | [port, targetPort, protocol]
//                or { targetPort, port?, protocol? }
export type ServicePorts = Record<
  string,
  | number
  | [number, Protocol]
  | [number, number]
  | [number, number, Protocol]
  | { targetPort: number; port?: number; protocol?: Protocol }
>;

export type Env = Record<
  string,
  | string
  | { secretKeyRef: { name: string; key: string; optional?: boolean } }
  | { configMapKeyRef: { name: string; key: string; optional?: boolean } }
  | { fieldRef: { fieldPath: string; apiVersion?: string } }
>;

type VolumeItem = { key: string; path?: string };

// a PVC a workload or namespace creates. `block` makes it a raw block device, which a container
// takes through `volumeDevices` rather than `volumeMounts` (kata passes it to the vm as a disk of
// its own, which virtiofs cannot match)
export interface PvcOptions {
  size: string;
  storageClass: string;
  block?: boolean;
}

// a PVC made with the pod and deleted with it: the same, with the storage class optional
export type EphemeralOptions = Omit<PvcOptions, "storageClass"> & {
  storageClass?: string;
};

// a PVC that exists, by name (what `Namespace.pvc` returns). `block` says it is a block device
export interface PvcRef {
  name: string;
  block?: boolean;
}

export type Volume =
  | { pvc: PvcOptions | PvcRef }
  | { configMap: string; items?: VolumeItem[]; defaultMode?: number }
  | { secret: string; items?: VolumeItem[]; defaultMode?: number }
  | { memory: { sizeLimit?: string } }
  | { ephemeral: EphemeralOptions }
  | { hostPath: { path: string; type?: string } };

export type Volumes = Record<string, Volume>;

export interface Probe {
  http?: { path: string; port: number | string; scheme?: string };
  tcp?: { port: number | string };
  exec?: { command: string[] };
  initialDelaySeconds?: number;
  periodSeconds?: number;
  timeoutSeconds?: number;
  successThreshold?: number;
  failureThreshold?: number;
}

// where a volume is mounted: a path, or paths, each to a path in the volume written as
// "./sub/path" ("./" for all of it), e.g. { "/config": "./", "/cache": "./cache" }
export type VolumeMount = string | Record<string, string>;

// a volume's mounts, as a container lists them
const volumeMounts = (container: string, volume: string, mount: VolumeMount) =>
  Object.entries(typeof mount === "string" ? { [mount]: "./" } : mount).map(
    ([mountPath, source]) => {
      const where = `container ${container}, volume ${volume}`;
      if (!mountPath.startsWith("/")) {
        throw new Error(
          `${where}: the mount path '${mountPath}' must be absolute (a path in the container)`,
        );
      }
      if (!source.startsWith("./")) {
        throw new Error(
          `${where}: '${source}' must be a path in the volume, written './${source.replace(/^\/+/, "")}' (or './' for all of it)`,
        );
      }
      const segments = source.slice(2).split("/");
      if (segments.at(-1) === "") segments.pop();
      if (segments.some((s) => s === "" || s === "." || s === "..")) {
        throw new Error(
          `${where}: '${source}' must name a path within the volume, without '.', '..' or '//'`,
        );
      }
      const subPath = segments.join("/") || undefined;
      return { name: volume, mountPath, subPath };
    },
  );

export interface ContainerOptions {
  image: string;
  containerPorts?: Ports;
  env?: Env;
  cmd?: string[];
  args?: string[];
  resources?: {
    requests?: Record<string, string>;
    limits?: Record<string, string>;
  };
  volumeMounts?: Record<string, VolumeMount>;
  // block volumes, each to the path of its device in the container
  volumeDevices?: Record<string, string>;
  securityContext?: SecurityContextOptions;
  readiness?: Probe;
  liveness?: Probe;
  startup?: Probe;
  // command run inside the container right after it starts
  postStart?: string[];
}

export type ProbeTarget = Pick<Probe, "http" | "tcp" | "exec">;

export interface ProbesOptions {
  // what readiness and startup check, when it differs from liveness
  ready?: ProbeTarget;
  // seconds the app has to start before liveness takes over (default 180), or false for no startup probe
  startup?: number | false;
}

export const probes = (
  target: ProbeTarget,
  opts: ProbesOptions = {},
): Pick<ContainerOptions, "readiness" | "liveness" | "startup"> => {
  const ready = opts.ready ?? target;
  return {
    readiness: { ...ready, timeoutSeconds: 5 },
    liveness: { ...target, timeoutSeconds: 5, failureThreshold: 6 },
    startup:
      opts.startup === false
        ? undefined
        : {
            ...ready,
            periodSeconds: 10,
            failureThreshold: Math.ceil((opts.startup ?? 180) / 10),
          },
  };
};

const containerPorts = (ports: Ports | undefined) =>
  ports &&
  Object.entries(ports).map(([name, v]) => {
    const [containerPort, protocol] = Array.isArray(v) ? v : [v, "TCP"];
    return { name, containerPort, protocol };
  });

const servicePort = (config: ServicePorts[string]) => {
  if (typeof config === "number") {
    return { port: config, protocol: "TCP" };
  }
  if (Array.isArray(config)) {
    if (config.length === 2) {
      const [first, second] = config;
      return typeof second === "string"
        ? { port: first, protocol: second }
        : { port: first, targetPort: second, protocol: "TCP" };
    }
    const [port, targetPort, protocol] = config;
    return { port, targetPort, protocol };
  }
  const { targetPort, port, protocol = "TCP" } = config;
  return {
    port: port ?? targetPort,
    targetPort: port ? targetPort : undefined,
    protocol,
  };
};

const env = (vars: Env | undefined) =>
  vars &&
  Object.entries(vars).map(([name, v]) =>
    typeof v === "string" ? { name, value: v } : { name, valueFrom: v },
  );

const probe = (config: Probe | undefined) => {
  if (!config) {
    return undefined;
  }
  const { http, tcp, exec, ...timing } = config;
  const result: Obj = { ...timing };
  if (http) {
    result.httpGet = http;
  } else if (tcp) {
    result.tcpSocket = tcp;
  } else if (exec) {
    result.exec = exec;
  }
  return Object.keys(result).length > 0 ? result : undefined;
};

const isClaimTemplate = (v: Volume): v is { pvc: PvcOptions } =>
  "pvc" in v && "size" in v.pvc;

const isBlock = (v: Volume): boolean =>
  ("pvc" in v && v.pvc.block === true) ||
  ("ephemeral" in v && v.ephemeral.block === true);

const items = (list: VolumeItem[] | undefined) =>
  list?.map((i) => ({ key: i.key, path: i.path ?? i.key }));

const inlineVolume = (name: string, v: Volume): Obj => {
  if ("configMap" in v) {
    return {
      name,
      configMap: {
        name: v.configMap,
        items: items(v.items),
        ...(v.defaultMode !== undefined && { defaultMode: v.defaultMode }),
      },
    };
  }
  if ("secret" in v) {
    return {
      name,
      secret: {
        secretName: v.secret,
        items: items(v.items),
        ...(v.defaultMode !== undefined && { defaultMode: v.defaultMode }),
      },
    };
  }
  if ("pvc" in v) {
    return {
      name,
      persistentVolumeClaim: { claimName: (v.pvc as { name: string }).name },
    };
  }
  if ("hostPath" in v) {
    return { name, hostPath: v.hostPath };
  }
  if ("ephemeral" in v) {
    return {
      name,
      ephemeral: {
        volumeClaimTemplate: {
          spec: {
            accessModes: ["ReadWriteOnce"],
            ...(v.ephemeral.block && { volumeMode: "Block" }),
            storageClassName: v.ephemeral.storageClass ?? "standard",
            resources: { requests: { storage: v.ephemeral.size } },
          },
        },
      },
    };
  }
  return {
    name,
    emptyDir: { medium: "Memory", sizeLimit: v.memory.sizeLimit },
  };
};

export interface WorkloadOptions {
  volumes?: Volumes;
  hostNetwork?: boolean;
  nodeSelector?: Record<string, string>;
  // the RuntimeClass to run the pods in, e.g. "kata" for a vm of their own
  runtimeClassName?: string;
  securityContext?: SecurityContextOptions;
  podAnnotations?: Record<string, string>;
  dnsConfig?: { ndots?: number };
  // written to the pod's /etc/hosts
  hostAliases?: { ip: string; hostnames: string[] }[];
  // deployments only
  replicas?: number;
}

// what a CronJob adds to a workload's options
export interface CronJobOptions {
  // a cron expression, in UTC
  schedule: string;
  // seconds a run may take, retries included, before it is stopped and failed
  deadline?: number;
  // how many times a failed run is retried
  retries?: number;
}

// the kinds that keep pods running (what a VPA, a Service or a monitor can point at)
export const workloadKinds = [
  "Deployment",
  "StatefulSet",
  "DaemonSet",
] as const;
export type WorkloadKind = (typeof workloadKinds)[number] | "CronJob";

const noReload = { "reloader.stakater.com/auto": "false" };

// the pod template of a workload: a CronJob's is in its job template
const templateOf = (obj: Obj): Obj | undefined =>
  obj.spec?.jobTemplate?.spec?.template ?? obj.spec?.template;

// a StatefulSet, Deployment, DaemonSet or CronJob, with the restricted security contexts by
// default. built from `opts`, or adopting `adopt`, an existing object (e.g. found in a chart), as
// it is
export class Workload {
  readonly kind: WorkloadKind;
  readonly name: string;
  private readonly containerSecurityContext?: SecurityContextOptions;
  private readonly volumeNames: Set<string>;
  private readonly blockVolumes = new Set<string>();
  private readonly sink?: (object: Obj) => void;
  private readonly obj: Obj;

  // `sink` receives what the workload adds beside itself: from `service()`, `podMonitor()` and `vpa()`
  constructor(
    kind: WorkloadKind,
    name: string,
    opts: WorkloadOptions & Partial<CronJobOptions> = {},
    sink?: (object: Obj) => void,
    adopt?: Obj,
  ) {
    this.kind = kind;
    this.name = name;
    this.sink = sink;

    if (adopt) {
      this.containerSecurityContext = undefined;
      this.volumeNames = new Set(
        (templateOf(adopt)?.spec?.volumes ?? []).map((v: Obj) => v.name),
      );
      // left as found: the lists are made when something is added to them (see `podSpec`)
      this.obj = adopt;
      return;
    }

    const claims = Object.entries(opts.volumes ?? {}).filter(([, v]) =>
      isClaimTemplate(v),
    );
    if (kind !== "StatefulSet" && claims.length > 0) {
      throw new Error(
        `${kind} does not support PVC templates (${claims.map(([n]) => n).join(", ")}). Use a StatefulSet for per-replica storage, or reference an existing PVC with { pvc: { name } }.`,
      );
    }
    if (kind === "CronJob" && !opts.schedule) {
      throw new Error(`CronJob ${name} needs a schedule.`);
    }
    this.containerSecurityContext = opts.securityContext;
    this.volumeNames = new Set(Object.keys(opts.volumes ?? {}));
    for (const [volume, v] of Object.entries(opts.volumes ?? {})) {
      if (isBlock(v)) this.blockVolumes.add(volume);
    }

    const volumes = Object.entries(opts.volumes ?? {})
      .filter(([, v]) => !isClaimTemplate(v))
      .map(([n, v]) => inlineVolume(n, v));

    const claimTemplates = Object.entries(opts.volumes ?? {})
      .filter((entry): entry is [string, { pvc: PvcOptions }] =>
        isClaimTemplate(entry[1]),
      )
      .map(([name, { pvc }]) => ({
        metadata: { name },
        spec: {
          accessModes: ["ReadWriteOnce"],
          ...(pvc.block && { volumeMode: "Block" }),
          resources: { requests: { storage: pvc.size } },
          storageClassName: pvc.storageClass,
        },
      }));

    const selector = { "app.kubernetes.io/name": name };
    const sec = securityContext(opts.securityContext);
    const podSpec = {
      hostNetwork: opts.hostNetwork,
      nodeSelector: opts.nodeSelector,
      runtimeClassName: opts.runtimeClassName,
      securityContext: sec.pod,
      hostAliases: opts.hostAliases,
      dnsConfig: opts.dnsConfig?.ndots
        ? { options: [{ name: "ndots", value: String(opts.dnsConfig.ndots) }] }
        : undefined,
      volumes,
      initContainers: [],
      containers: [],
    };

    if (kind === "CronJob") {
      this.obj = {
        apiVersion: "batch/v1",
        kind,
        // prevent reloader from reloading cronjobs and manually triggering jobs
        metadata: { name, annotations: noReload },
        spec: {
          schedule: opts.schedule,
          concurrencyPolicy: "Forbid",
          successfulJobsHistoryLimit: 1,
          failedJobsHistoryLimit: 3,
          jobTemplate: {
            metadata: { annotations: noReload },
            spec: {
              backoffLimit: opts.retries,
              activeDeadlineSeconds: opts.deadline,
              template: {
                metadata: {
                  labels: selector,
                  annotations: opts.podAnnotations,
                },
                spec: { ...podSpec, restartPolicy: "Never" },
              },
            },
          },
        },
      };
      return;
    }

    // deployments don't annotate their pods; stateful sets and daemon sets do
    const template =
      this.kind === "Deployment"
        ? { metadata: { labels: selector }, spec: podSpec }
        : {
            metadata: { labels: selector, annotations: opts.podAnnotations },
            spec: podSpec,
          };

    this.obj = {
      apiVersion: "apps/v1",
      kind: this.kind,
      metadata: { name: this.name },
      spec: {
        replicas: this.kind === "Deployment" ? (opts.replicas ?? 1) : undefined,
        selector: { matchLabels: selector },
        template,
        volumeClaimTemplates:
          claimTemplates.length > 0 ? claimTemplates : undefined,
      },
    };
  }

  private container(name: string, opts: ContainerOptions) {
    const { container } = securityContext({
      ...this.containerSecurityContext,
      ...opts.securityContext,
    });
    const where = (volume: string) => `container ${name}, volume ${volume}`;
    for (const volume of Object.keys(opts.volumeMounts ?? {})) {
      if (this.blockVolumes.has(volume)) {
        throw new Error(
          `${where(volume)}: a block volume is a device, not a mount: list it in volumeDevices`,
        );
      }
    }
    for (const [volume, devicePath] of Object.entries(
      opts.volumeDevices ?? {},
    )) {
      if (!this.blockVolumes.has(volume)) {
        throw new Error(
          `${where(volume)}: volumeDevices takes block volumes only ({ pvc: { ..., block: true } })`,
        );
      }
      if (!devicePath.startsWith("/")) {
        throw new Error(
          `${where(volume)}: the device path '${devicePath}' must be absolute (a path in the container)`,
        );
      }
    }
    return {
      name,
      image: opts.image,
      command: opts.cmd,
      args: opts.args,
      env: env(opts.env),
      ports: containerPorts(opts.containerPorts),
      resources: opts.resources,
      securityContext: container,
      volumeMounts:
        opts.volumeMounts &&
        Object.entries(opts.volumeMounts).flatMap(([volume, mount]) =>
          volumeMounts(name, volume, mount),
        ),
      volumeDevices:
        opts.volumeDevices &&
        Object.entries(opts.volumeDevices).map(([volume, devicePath]) => ({
          name: volume,
          devicePath,
        })),
      readinessProbe: probe(opts.readiness),
      livenessProbe: probe(opts.liveness),
      startupProbe: probe(opts.startup),
      lifecycle: opts.postStart && {
        postStart: { exec: { command: opts.postStart } },
      },
    };
  }

  private get podSpec(): Obj {
    return (templateOf(this.obj)!.spec ??= {});
  }

  // a CronJob has no pods to keep running, so nothing to point a service, monitor or VPA at
  private longRunning(what: string): void {
    if (this.kind === "CronJob") {
      throw new Error(
        `CronJob ${this.name} has no pods to run ${what} against: its jobs come and go.`,
      );
    }
  }

  addContainer(name: string, opts: ContainerOptions): this {
    (this.podSpec.containers ??= []).push(this.container(name, opts));
    return this;
  }

  addInitContainer(name: string, opts: ContainerOptions): this {
    (this.podSpec.initContainers ??= []).push(this.container(name, opts));
    return this;
  }

  // labels the pods, leaving the selector as it is
  addPodLabels(labels: Record<string, string>): this {
    const metadata = (templateOf(this.obj)!.metadata ??= {});
    metadata.labels = { ...metadata.labels, ...labels };
    return this;
  }

  addVolume(name: string, volume: Volume): this {
    if (this.volumeNames.has(name)) {
      throw new Error(`Volume "${name}" is already defined on this workload.`);
    }
    if (isClaimTemplate(volume)) {
      throw new Error(
        `addVolume does not support PVC templates (${name}). Declare it in the workload's volumes instead.`,
      );
    }
    (this.podSpec.volumes ??= []).push(inlineVolume(name, volume));
    this.volumeNames.add(name);
    if (isBlock(volume)) this.blockVolumes.add(name);
    return this;
  }

  service(ports: ServicePorts): Service {
    this.longRunning("a service");
    const service = {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: this.name },
      spec: {
        selector: this.obj.spec.selector.matchLabels,
        ports: Object.entries(ports).map(([name, config]) =>
          compact({ name, ...servicePort(config) }),
        ),
      },
    };
    this.sink?.(service);
    return new Service(service, (object) => this.sink?.(object));
  }

  // scrapes the pods' container port named `port`
  podMonitor(port: string, opts?: MonitorOptions): this {
    this.longRunning("a monitor");
    this.sink?.(
      podMonitor(this.name, this.obj.spec.selector.matchLabels, port, opts),
    );
    return this;
  }

  // what routes and autoscalers point at
  get target(): VpaTarget {
    return { kind: this.kind, name: this.name };
  }

  vpa(opts?: VpaOptions): this {
    this.longRunning("an autoscaler");
    this.sink?.(vpa(this.target, opts));
    return this;
  }

  // the PVC behind a volume, read from the object: a claim template's (`<volume>-<name>-0`, so
  // one replica only), or the claim a pod volume names
  claimName(volume: string): string {
    const what = `volume "${volume}" of ${this.kind} ${this.name}`;
    const template = (this.obj.spec.volumeClaimTemplates ?? []).find(
      (t: Obj) => t.metadata?.name === volume,
    );
    if (template) {
      const replicas = this.obj.spec.replicas ?? 1;
      if (replicas !== 1) {
        throw new Error(
          `The ${what} is ${replicas} PVCs, one per replica: name the one you mean.`,
        );
      }
      return `${volume}-${this.name}-0`;
    }
    const v = (templateOf(this.obj)?.spec?.volumes ?? []).find(
      (v: Obj) => v.name === volume,
    );
    if (!v) {
      throw new Error(`There is no ${what}.`);
    }
    if (!v.persistentVolumeClaim) {
      throw new Error(`The ${what} is not a PVC.`);
    }
    return v.persistentVolumeClaim.claimName;
  }

  // the user and group the pods run as, if the pod spec says both
  get podUser(): { uid: number; gid: number } | undefined {
    const sc = templateOf(this.obj)?.spec?.securityContext;
    return sc?.runAsUser !== undefined && sc?.runAsGroup !== undefined
      ? { uid: sc.runAsUser, gid: sc.runAsGroup }
      : undefined;
  }

  objects(): Obj[] {
    return [compact(this.obj)];
  }
}

export interface VpaTarget {
  kind: string;
  name: string;
  // required for targets outside workloadKinds, which otherwise default to apps/v1
  apiVersion?: string;
}

export interface VpaOptions {
  // recommend only: never evict or resize
  advisory?: boolean;
}

// a VerticalPodAutoscaler for a workload, resizing pods in place where it can
export const vpa = (target: VpaTarget, opts: VpaOptions = {}): Obj => {
  const apiVersion = (workloadKinds as readonly string[]).includes(target.kind)
    ? "apps/v1"
    : target.apiVersion;
  return {
    apiVersion: "autoscaling.k8s.io/v1",
    kind: "VerticalPodAutoscaler",
    metadata: { name: target.name },
    spec: {
      targetRef: { apiVersion, kind: target.kind, name: target.name },
      updatePolicy: { updateMode: opts.advisory ? "Off" : "InPlaceOrRecreate" },
    },
  };
};
