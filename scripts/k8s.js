import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ACTIONS } from '../functions/commandes/actions.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLUSTER = 'camelkstatemachine';
const CONTEXT = `kind-${CLUSTER}`;
const NAMESPACE = 'asl';
const CAMEL_NAMESPACE = 'camel-k';
const REGISTRY = `${CLUSTER}-registry`;
const REGISTRY_PORT = 5002;
const KUBECONFIG = join(ROOT, '.kube', 'config');
const ENV_FILE = join(ROOT, '.env');
const KAMEL_VERSION = '2.11.0';
const KNATIVE_VERSION = 'knative-v1.24.0';

const manifests = [
  {
    name: 'Knative Serving CRDs',
    url: `https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-crds.yaml`,
    sha256: '85dfaab78eb0032e920f754198ee9f2c7e94d1ae6d3583768b0ba910646f5f36',
  },
  {
    name: 'Knative Serving',
    url: `https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-core.yaml`,
    sha256: '04535dccf8f7bc615e7a21e9cbf73bb133daef3047e91488f203900ba81fb2c3',
  },
  {
    name: 'Kourier',
    url: `https://github.com/knative-extensions/net-kourier/releases/download/${KNATIVE_VERSION}/kourier.yaml`,
    sha256: '60c7f7a1c1d503075f653e58e2a5b48d0417da5659f0d2be988b8fa1c2b165f8',
  },
  {
    name: 'Knative Eventing CRDs',
    url: `https://github.com/knative/eventing/releases/download/${KNATIVE_VERSION}/eventing-crds.yaml`,
    sha256: '77a83bda10228be5e3cea6c7d066f92b9bb8530f5cbce4f09cdb06488cab6dd6',
  },
  {
    name: 'Knative Eventing',
    url: `https://github.com/knative/eventing/releases/download/${KNATIVE_VERSION}/eventing-core.yaml`,
    sha256: 'a91066e58de9104b81e58c41409ab3a504a748aff983781144aa94a0a42d5c2b',
  },
  {
    name: 'RabbitMQ Source',
    url: `https://github.com/knative-extensions/eventing-rabbitmq/releases/download/${KNATIVE_VERSION}/rabbitmq-source.yaml`,
    sha256: '28cf39fceb65ebe6f64cb170caaca2df29893218b945ec25dd9d6f76d83ee054',
  },
  {
    name: 'RabbitMQ topology CRDs',
    url: 'https://github.com/rabbitmq/messaging-topology-operator/releases/download/v1.20.6/messaging-topology-operator.yaml',
    sha256: '1c58de4f838fe49a156cd67b3c6f00ecb2782eef4f6fa9cf95f664fc19f4164f',
    only: /^  name: (?:bindings|exchanges|queues)\.rabbitmq\.com$/m,
  },
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 8 * 1024 * 1024,
    stdio: options.input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    timeout: options.timeout ?? 120_000,
  });
  if (result.error) throw new Error(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`${command} ${args[0] ?? ''} failed${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout.trim();
}

function kubectl(args, options = {}) {
  return run('kubectl', ['--kubeconfig', KUBECONFIG, '--context', CONTEXT, ...args], options);
}

async function download(url, expectedSha256) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expectedSha256) throw new Error(`SHA-256 checksum mismatch: ${url}`);
  return data;
}

function existsCluster() {
  return run('kind', ['get', 'clusters']).split(/\s+/).includes(CLUSTER);
}

async function ensureRegistry() {
  const exists = spawnSync('docker', ['inspect', REGISTRY], { encoding: 'utf8', stdio: 'ignore' }).status === 0;
  if (!exists) {
    run('docker', [
      'run', '-d', '--restart=always', '-p', `127.0.0.1:${REGISTRY_PORT}:5000`,
      '--name', REGISTRY, 'registry:2',
    ]);
  } else {
    const running = run('docker', ['inspect', '-f', '{{.State.Running}}', REGISTRY]) === 'true';
    if (!running) run('docker', ['start', REGISTRY]);
  }
}

async function ensureCluster() {
  await mkdir(dirname(KUBECONFIG), { recursive: true, mode: 0o700 });
  if (!existsCluster()) {
    run('kind', [
      'create', 'cluster', '--name', CLUSTER, '--kubeconfig', KUBECONFIG,
      '--config', join(ROOT, 'k8s', 'kind.yaml'), '--wait', '180s',
    ], { timeout: 240_000 });
  } else {
    const nodes = run('kind', ['get', 'nodes', '--name', CLUSTER]).split(/\s+/).filter(Boolean);
    for (const node of nodes) {
      const running = run('docker', ['inspect', '-f', '{{.State.Running}}', node]) === 'true';
      if (!running) run('docker', ['start', node]);
    }
    run('kind', ['export', 'kubeconfig', '--name', CLUSTER, '--kubeconfig', KUBECONFIG]);
  }

  const networks = JSON.parse(run('docker', ['inspect', '-f', '{{json .NetworkSettings.Networks}}', REGISTRY]));
  if (!networks.kind) run('docker', ['network', 'connect', 'kind', REGISTRY]);

  const nodes = run('kind', ['get', 'nodes', '--name', CLUSTER]).split(/\s+/).filter(Boolean);
  const registryDir = `/etc/containerd/certs.d/${REGISTRY}:5000`;
  for (const node of nodes) {
    run('docker', ['exec', node, 'mkdir', '-p', registryDir]);
    run('docker', ['exec', '-i', node, 'cp', '/dev/stdin', `${registryDir}/hosts.toml`], {
      input: `[host."http://${REGISTRY}:5000"]\n`,
    });
  }

  kubectl(['apply', '-f', '-'], {
    input: `apiVersion: v1
kind: ConfigMap
metadata:
  name: local-registry-hosting
  namespace: kube-public
data:
  localRegistryHosting.v1: |
    host: "localhost:${REGISTRY_PORT}"
    help: "https://kind.sigs.k8s.io/docs/user/local-registry/"
`,
  });
}

async function ensureCredentials() {
  let values;
  try {
    values = Object.fromEntries((await readFile(ENV_FILE, 'utf8'))
      .split(/\r?\n/)
      .filter(line => line && !line.startsWith('#'))
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }));
  } catch {
    values = {
      RABBITMQ_PASSWORD: randomBytes(32).toString('base64url'),
      REDIS_PASSWORD: randomBytes(32).toString('base64url'),
    };
    await writeFile(ENV_FILE,
      `RABBITMQ_PASSWORD=${values.RABBITMQ_PASSWORD}\nREDIS_PASSWORD=${values.REDIS_PASSWORD}\n`,
      { mode: 0o600 });
  }
  if (!values.RABBITMQ_PASSWORD || !values.REDIS_PASSWORD) {
    throw new Error(`${ENV_FILE} must contain RABBITMQ_PASSWORD and REDIS_PASSWORD.`);
  }
  await chmod(ENV_FILE, 0o600);
  return values;
}

async function applyKnative() {
  const topologyCrdsMissing = !kubectl(['get', 'crd', 'queues.rabbitmq.com', '--ignore-not-found', '-o', 'name']);
  for (const manifest of manifests) {
    console.log(`Installing ${manifest.name}…`);
    let content = (await download(manifest.url, manifest.sha256)).toString('utf8');
    if (manifest.only) content = content.split(/^---\s*$/m).filter(doc => manifest.only.test(doc)).join('\n---\n');
    kubectl(['apply', '--server-side', '--force-conflicts', '-f', '-'], { input: content });
    if (manifest.name.endsWith('CRDs')) {
      kubectl(['wait', '--for=condition=Established', 'crd', '--all', '--timeout=180s'], { timeout: 200_000 });
    }
  }
  kubectl(['patch', 'configmap/config-network', '-n', 'knative-serving', '--type=merge',
    '-p', '{"data":{"ingress-class":"kourier.ingress.networking.knative.dev"}}']);
  kubectl(['patch', 'configmap/config-deployment', '-n', 'knative-serving', '--type=merge',
    '-p', `{"data":{"registries-skipping-tag-resolving":"${REGISTRY}:5000,localhost:${REGISTRY_PORT},dev.local"}}`]);
  for (const [namespace, deployment] of [
    ['knative-serving', 'activator'],
    ['knative-serving', 'autoscaler'],
    ['knative-serving', 'controller'],
    ['knative-eventing', 'eventing-controller'],
    ['knative-sources', 'rabbitmq-controller-manager'],
    ['kourier-system', '3scale-kourier-gateway'],
  ]) {
    kubectl(['rollout', 'status', `deployment/${deployment}`, '-n', namespace, '--timeout=240s'], { timeout: 260_000 });
  }
  if (topologyCrdsMissing) {
    kubectl(['rollout', 'restart', 'deployment/rabbitmq-controller-manager', '-n', 'knative-sources']);
    kubectl(['rollout', 'status', 'deployment/rabbitmq-controller-manager', '-n', 'knative-sources', '--timeout=180s'], {
      timeout: 200_000,
    });
  }
}

async function installKamelCli() {
  const binary = join(ROOT, '.tools', 'bin', 'kamel');
  const isReady = spawnSync(binary, ['version'], { encoding: 'utf8', stdio: 'ignore' }).status === 0;
  if (isReady) return binary;

  const platform = {
    'darwin-arm64': 'darwin-arm64',
    'darwin-x64': 'darwin-amd64',
    'linux-arm64': 'linux-arm64',
    'linux-x64': 'linux-amd64',
  }[`${process.platform}-${process.arch}`];
  if (!platform) throw new Error(`Unsupported platform for kamel: ${process.platform}-${process.arch}.`);

  const archiveName = `camel-k-client-${KAMEL_VERSION}-${platform}.tar.gz`;
  const baseUrl = `https://downloads.apache.org/camel/camel-k/${KAMEL_VERSION}`;
  const [archiveResponse, checksumResponse] = await Promise.all([
    fetch(`${baseUrl}/${archiveName}`, { signal: AbortSignal.timeout(60_000) }),
    fetch(`${baseUrl}/${archiveName}.sha512`, { signal: AbortSignal.timeout(60_000) }),
  ]);
  if (!archiveResponse.ok || !checksumResponse.ok) {
    throw new Error(`Could not download Camel K CLI ${KAMEL_VERSION}.`);
  }
  const archive = Buffer.from(await archiveResponse.arrayBuffer());
  const checksumText = await checksumResponse.text();
  const expected = checksumText.match(/\b[a-f0-9]{128}\b/i)?.[0].toLowerCase();
  const actual = createHash('sha512').update(archive).digest('hex');
  if (!expected || expected !== actual) {
    throw new Error('Camel K CLI SHA-512 verification failed.');
  }

  const toolsDir = dirname(binary);
  await mkdir(toolsDir, { recursive: true });
  const archivePath = join(toolsDir, archiveName);
  await writeFile(archivePath, archive);
  run('tar', ['-xzf', archivePath, '-C', toolsDir]);
  await unlink(archivePath);
  const extracted = join(toolsDir, 'kamel');
  await chmod(extracted, 0o755);
  await rename(extracted, binary);
  return binary;
}

async function installCamelK() {
  kubectl(['apply', '-f', '-'], {
    input: `apiVersion: v1
kind: Namespace
metadata:
  name: ${CAMEL_NAMESPACE}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: camel-k-operator-configmap-configuration
  namespace: ${CAMEL_NAMESPACE}
data:
  REGISTRY_ADDRESS: "${REGISTRY}:5000"
  REGISTRY_INSECURE: "true"
`,
  });
  kubectl(['apply', '--server-side', '--force-conflicts', '-k',
    'https://github.com/apache/camel-k/install/overlays/all-namespaces?ref=v2.11.0'],
    { timeout: 240_000 });
  kubectl(['rollout', 'status', 'deployment/camel-k-operator', '-n', CAMEL_NAMESPACE, '--timeout=240s'],
    { timeout: 260_000 });

  const kamel = await installKamelCli();
  const source = join(ROOT, 'runtime', 'src', 'main', 'java', 'dev', 'camelkstatemachine');
  const args = [
    'run', '--name', 'asl-orchestrator', '--namespace', NAMESPACE,
    '--trait', 'knative-service.enabled=false',
    '--trait', 'service.enabled=true',
    '--trait', 'environment.vars=REDIS_HOST=redis',
    '--trait', 'environment.vars=REDIS_PORT=6379',
    '--trait', 'environment.vars=REDIS_PASSWORD=secret:atelier-credentials/REDIS_PASSWORD',
    '--trait', 'environment.vars=RABBITMQ_HOST=rabbitmq',
    '--trait', 'environment.vars=RABBITMQ_PORT=5672',
    '--trait', 'environment.vars=RABBITMQ_USER=studio',
    '--trait', 'environment.vars=RABBITMQ_PASSWORD=secret:atelier-credentials/RABBITMQ_PASSWORD',
    join(source, 'AslRouter.java'),
    join(source, 'ExecutionStore.java'),
    join(source, 'OrchestratorRoute.java'),
  ];
  const phase = kubectl([
    'get', 'integrations.camel.apache.org/asl-orchestrator', '-n', NAMESPACE,
    '--ignore-not-found', '-o', 'jsonpath={.status.phase}',
  ]);
  if (phase && phase !== 'Running') {
    kubectl(['delete', 'kservice.serving.knative.dev/asl-orchestrator', '-n', NAMESPACE, '--ignore-not-found=true']);
    kubectl(['delete', 'integrations.camel.apache.org/asl-orchestrator', '-n', NAMESPACE, '--wait=true']);
  }
  run(kamel, args, { timeout: 900_000, env: { ...process.env, KUBECONFIG } });
  kubectl(['wait', '--for=condition=Ready', 'integration/asl-orchestrator', '-n', NAMESPACE, '--timeout=900s'], {
    timeout: 920_000,
  });
}

async function waitDeployment(name, namespace = NAMESPACE) {
  kubectl(['rollout', 'status', `deployment/${name}`, '-n', namespace, '--timeout=240s'], { timeout: 260_000 });
}

async function waitForRegistry() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${REGISTRY_PORT}/v2/`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {}
    await sleep(1000);
  }
  throw new Error('The local Docker registry is not responding on localhost.');
}

async function deployFunction() {
  const tag = `localhost:${REGISTRY_PORT}/asl/order-action:dev`;
  run('docker', ['build', '--tag', tag, '-f', 'Dockerfile', '.'], {
    cwd: join(ROOT, 'functions', 'commandes'),
    timeout: 600_000,
  });
  run('docker', ['push', tag], { timeout: 300_000 });
  // A digest (not the mutable :dev tag) makes Knative roll out a new revision when the code changes.
  const digest = run('docker', ['inspect', '--format', '{{range .RepoDigests}}{{println .}}{{end}}', tag])
    .split('\n').map(line => line.trim()).find(line => line.startsWith(`localhost:${REGISTRY_PORT}/asl/order-action@`));
  if (!digest) throw new Error('Could not read the pushed action image digest.');
  return `${REGISTRY}:5000/asl/order-action@${digest.split('@')[1]}`;
}

function functionManifests(image) {
  return ACTIONS.flatMap(({ resource, functionName, queueName }) => {
    return [
      `apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${functionName}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/min-scale: "0"
        autoscaling.knative.dev/max-scale: "2"
    spec:
      containers:
        - image: ${image}
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8080
          env:
            - name: FUNCTION_RESOURCE
              value: "${resource}"
            - name: REDIS_HOST
              value: redis
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: atelier-credentials
                  key: REDIS_PASSWORD
            - name: RABBITMQ_URL
              valueFrom:
                secretKeyRef:
                  name: atelier-credentials
                  key: RABBITMQ_URL`,
      `apiVersion: sources.knative.dev/v1alpha1
kind: RabbitmqSource
metadata:
  name: ${functionName}
spec:
  rabbitmqClusterReference:
    namespace: ${NAMESPACE}
    connectionSecret:
      name: atelier-credentials
  rabbitmqResourcesConfig:
    predeclared: true
    queueName: ${queueName}
    parallelism: 4
  delivery:
    retry: 3
    backoffPolicy: linear
    backoffDelay: PT1S
  sink:
    ref:
      apiVersion: serving.knative.dev/v1
      kind: Service
      name: ${functionName}`,
    ].join('\n---\n');
  }).join('\n---\n');
}

async function waitForHttp(url, headers = {}) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
      if (response.ok) return response;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`Service unavailable: ${url}`);
}

async function waitForRabbitSource(name) {
  kubectl([
    'wait', '--for=condition=Ready', `rabbitmqsources.sources.knative.dev/${name}`,
    '-n', NAMESPACE, '--timeout=240s',
  ], { timeout: 260_000 });
  for (let attempt = 0; attempt < 18; attempt += 1) {
    const deployments = kubectl([
      'get', 'deployments', '-n', NAMESPACE, '-l', `eventing.knative.dev/SourceName=${name}`, '-o', 'name',
    ]).split(/\s+/).filter(Boolean);
    if (deployments.length > 0) {
      kubectl(['wait', '--for=condition=Available', deployments[0], '-n', NAMESPACE, '--timeout=120s'], {
        timeout: 140_000,
      });
      return;
    }
    await sleep(5000);
  }
  throw new Error(`RabbitMQ Source adapter ${name} was not created.`);
}

async function declareRabbitResources(values) {
  const child = spawn('kubectl', [
    '--kubeconfig', KUBECONFIG, '--context', CONTEXT, '-n', NAMESPACE,
    'port-forward', 'service/rabbitmq', '15672:15672', '--address', '127.0.0.1',
  ], { cwd: ROOT, stdio: 'ignore', env: process.env });
  const auth = `Basic ${Buffer.from(`studio:${values.RABBITMQ_PASSWORD}`).toString('base64')}`;
  const headers = { authorization: auth, 'content-type': 'application/json' };
  try {
    await waitForHttp('http://127.0.0.1:15672/api/overview', { authorization: auth });
    async function request(method, path, body) {
      const response = await fetch(`http://127.0.0.1:15672/api/${path}`, {
        method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`RabbitMQ declaration failed (${response.status}): ${path}`);
    }
    await request('PUT', 'exchanges/%2F/asl', { type: 'topic', durable: true, auto_delete: false, arguments: {} });
    for (const name of ['asl.commands', 'asl.task.results', ...ACTIONS.map(action => action.queueName)]) {
      await request('PUT', `queues/%2F/${encodeURIComponent(name)}`, { durable: true, auto_delete: false, arguments: {} });
      await request('POST', `bindings/%2F/e/asl/q/${encodeURIComponent(name)}`, { routing_key: name, arguments: {} });
    }
  } finally {
    child.kill('SIGTERM');
  }
}

async function up() {
  const values = await ensureCredentials();
  await ensureRegistry();
  await ensureCluster();

  kubectl(['apply', '-f', '-'], {
    input: `apiVersion: v1
kind: Namespace
metadata:
  name: ${NAMESPACE}
---
apiVersion: v1
kind: Secret
metadata:
  name: atelier-credentials
  namespace: ${NAMESPACE}
type: Opaque
stringData:
  RABBITMQ_USER: "studio"
  RABBITMQ_PASSWORD: "${values.RABBITMQ_PASSWORD}"
  RABBITMQ_URL: "amqp://studio:${encodeURIComponent(values.RABBITMQ_PASSWORD)}@rabbitmq.asl.svc.cluster.local:5672"
  uri: "http://rabbitmq.asl.svc.cluster.local"
  username: "studio"
  password: "${values.RABBITMQ_PASSWORD}"
  port: "5672"
  REDIS_PASSWORD: "${values.REDIS_PASSWORD}"
`,
  });
  kubectl(['apply', '-n', NAMESPACE, '-f', join(ROOT, 'k8s', 'services.yaml')]);
  await waitDeployment('rabbitmq');
  await waitDeployment('redis');

  await applyKnative();
  await installCamelK();
  await waitForRegistry();
  const image = await deployFunction();
  await declareRabbitResources(values);
  kubectl(['delete', 'rabbitmqsources.sources.knative.dev/commandes', '-n', NAMESPACE, '--ignore-not-found=true']);
  kubectl(['delete', 'kservice.serving.knative.dev/commandes', '-n', NAMESPACE, '--ignore-not-found=true']);
  kubectl(['apply', '-n', NAMESPACE, '-f', '-'], { input: functionManifests(image) });
  for (const { functionName } of ACTIONS) {
    kubectl(['wait', '--for=condition=Ready', `kservice.serving.knative.dev/${functionName}`,
      '-n', NAMESPACE, '--timeout=240s'], { timeout: 260_000 });
    await waitForRabbitSource(functionName);
  }
  console.log(`Ready: cluster ${CONTEXT}, local API at http://127.0.0.1:8080.`);
}

function status() {
  if (!existsCluster()) {
    console.log(`Cluster ${CLUSTER} not found. Run npm run k8s:up.`);
    return;
  }
  for (const [resource, args] of [
    ['Pods', ['get', 'pods', '-A', '-o', 'wide']],
    ['Knative services', ['get', 'ksvc', '-n', NAMESPACE]],
    ['Camel K integrations', ['get', 'integrations.camel.apache.org', '-n', NAMESPACE]],
  ]) {
    console.log(`\n${resource}`);
    console.log(kubectl(args));
  }
}

function down() {
  if (!existsCluster()) {
    console.log(`Cluster ${CLUSTER} not found.`);
    return;
  }
  const nodes = run('kind', ['get', 'nodes', '--name', CLUSTER]).split(/\s+/).filter(Boolean);
  for (const node of nodes) {
    const running = run('docker', ['inspect', '-f', '{{.State.Running}}', node]) === 'true';
    if (running) run('docker', ['stop', node]);
  }
  const registryRunning = run('docker', ['inspect', '-f', '{{.State.Running}}', REGISTRY]) === 'true';
  if (registryRunning) run('docker', ['stop', REGISTRY]);
  console.log(`Cluster ${CLUSTER} stopped. Data and PVCs were preserved.`);
}

const action = process.argv[2] ?? 'status';
try {
  if (action === 'up') await up();
  else if (action === 'status') status();
  else if (action === 'down') down();
  else throw new Error(`Unknown command: ${action}`);
} catch (error) {
  console.error(`Infrastructure error: ${error.message}`);
  process.exitCode = 1;
}
