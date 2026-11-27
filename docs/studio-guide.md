# Camel K State Machine

*Field guide to the Kubernetes stack, Camel K orchestration, and order execution.*

## 01 · Run the studio locally

The Electron studio lets you edit an Amazon States Language (ASL) definition without starting any infrastructure. To **execute** it, the studio sends the definition and JSON input to a Camel K router on a local Kubernetes cluster. No AWS account is involved. The router decides what runs next; a Knative service performs each order action.

![Figure 1. The studio calls only the router. Work leaves it through RabbitMQ and comes back on the result queue. Redis holds the execution record.](assets/studio/runtime.svg)

**First run.** Install Node.js 22.22 or later, Java 21 or later, Maven, Docker, `kind` and `kubectl`. Start Docker, then run:

```sh
cd ~/camelkstatemachine
npm install
npm run k8s:up
npm start
```

Choose **Open studio**. The welcome animation is a simulation; the **Event log** inside the studio reads the selected execution. To stop the cluster without deleting its data, use `npm run k8s:down`. Keep the generated `.env` with the project so the next start uses the same credentials.

**Delivery guarantee.** Redis commits the router's state change and outgoing messages together. Publishing to RabbitMQ is separate, so delivery is *at least once*. The demo action stores its simulated effect and result under an idempotency key in Redis. A real payment or shipping provider would need its own duplicate-request protection.

## 02 · The stack, layer by layer

Everything runs on your machine. Docker hosts a single-node **kind** cluster and a separate local image registry. Namespace `asl` contains the router, action services, source adapters, RabbitMQ and Redis. The desktop app, build tools and registry stay outside the Kubernetes cluster.

![Figure 2. Five layers, from the Electron desktop down to the host. Colours identify the technology across every diagram in this guide.](assets/studio/stack-layers.svg)

Application workloads live in namespace `asl`; platform controllers have separate namespaces. **Camel K** builds the three Java source files into the `asl-orchestrator` Integration: a Deployment behind a ClusterIP Service. The operator manages the Integration; the Java router makes the ASL decisions. **Knative Serving** runs one service per ASL resource. With no traffic, an action service can scale to zero; the activator holds its first request while a pod starts. Kourier is the HTTP gateway. **Knative Eventing** connects each action queue to its service through a `RabbitmqSource` adapter. RabbitMQ and Redis are plain Deployments with 2 Gi local-path volumes.

![Figure 3. What runs where. Electron reaches only the Integration. Each of the ten actions has its own queue, source adapter and Knative Service; all share one image.](assets/studio/k8s-topology.svg)

| Namespace | Runs | Needed for |
|---|---|---|
| `asl` | Integration, 10 Knative Services, 10 source adapters, RabbitMQ, Redis, Secret | The application |
| `camel-k` | `camel-k-operator` | Building and running the Integration |
| `knative-serving`, `kourier-system` | Activator, autoscaler, controller, Kourier gateway | Scale-to-zero action services |
| `knative-eventing`, `knative-sources` | Eventing controller, RabbitMQ source controller | Queue-to-HTTP delivery |
| `kube-system`, `local-path-storage` | Control plane, CoreDNS, kindnet, volume provisioner | The cluster itself |

**Connections and storage.** Internal ports: RabbitMQ `5672`/`15672` (AMQP/management), Redis `6379`. Registry: host loopback `5002`, kind network `5000`. Credentials come from Secret `atelier-credentials`. Redis uses AOF; the PVCs stay on the kind node. Stopping preserves data; deleting the node/cluster loses it. This is not highly available. Only action services scale to zero.

## 03 · How `npm run k8s:up` builds it

`npm run k8s:up` (in `scripts/k8s.js`) follows the nine stages below. It reuses the existing cluster, registry and `.env`, reapplies manifests, then rebuilds the action image and pins it by digest. A changed image produces a new Knative revision. Knative and RabbitMQ topology manifests are release-pinned and SHA-256 checked; the Camel K operator uses a versioned Git overlay, and the downloaded `kamel` archive is SHA-512 checked. A rerun can roll out workloads, so wait for it to finish before restarting the studio.

![Figure 4. The bootstrap pipeline. Steps 1–3 prepare Docker; steps 4–9 run against the cluster. npm start then opens the port-forward.](assets/studio/bootstrap-pipeline.svg)

| Component | Version | Source |
|---|---|---|
| Kubernetes (kind node) | Not pinned by this project | Installed `kind` default node image |
| Camel K operator and `kamel` | 2.11.0 | `apache/camel-k`, all-namespaces overlay |
| Knative, Kourier, RabbitMQ Source | 1.24.0 | Release manifests, SHA-256 checked |
| RabbitMQ topology CRDs | 1.20.6 | Queue, Exchange and Binding only |
| RabbitMQ / Redis images | `4-management` / `7.4-alpine` | `k8s/services.yaml` |

**Check the stack.** From the project folder:

```sh
export KUBECONFIG=$PWD/.kube/config
npm run k8s:status
kubectl get integrations,ksvc,rabbitmqsources -n asl
kubectl logs -n asl deploy/asl-orchestrator --tail=50
```

A Knative Service with no ready pods is normal: it scales up on the next task.

## 04 · One Task through Camel K, RabbitMQ and Redis

The router never calls an action directly. It commits each decision to Redis together with an *outbox* of messages to send. A timer then publishes those messages to RabbitMQ. Results return on a queue and are matched to the waiting Task by idempotency key.

![Figure 5. A Task state from submission to result. Task dispatch and completion use steps 7–14; control states advance without calling an action service.](assets/studio/task-sequence.svg)

| Camel K route | Triggered by | What it does |
|---|---|---|
| `POST /api/executions` | Studio | Validates the ASL, stores the execution with its first outbox item, returns `202` |
| `GET /api/executions[/{id}]` | Studio list and polling | Reads snapshots, events and step history from Redis |
| Consumer `asl.commands` | Advance message | Runs one state of one thread and commits the result |
| Consumer `asl.task.results` | Action result | Finds the pending Task by idempotency key and commits its output |
| `timer:asl-outbox` (250 ms) | Timer | Publishes outbox items to `asl.commands` or `asl.fn.<service>.<action>` |

A commit is one Lua script: it checks the execution `revision`, then writes the snapshot, step records, events and outbox together. If two results race, the loser rereads the execution and retries, up to 20 times.

| Redis key | Type | Holds |
|---|---|---|
| `asl:execution:<id>` | Hash | Snapshot `payload`, `revision` and `status` |
| `asl:execution:<id>:events` | List | Latest 1,000 execution events |
| `asl:execution:<id>:step:<visit>` | Hash | Input, Task input, result and output of one state visit |
| `asl:executions:index` | Sorted set | Execution IDs by start time, for **Recent runs** |
| `asl:outbox`, `asl:outbox:processing` | Lists | Messages waiting for, or being published to, RabbitMQ |
| `asl:idempotency:<key>`, `asl:document:<order>` | Strings | Written by actions: cached result and order document |
| `asl:business:events` | List | Business events emitted by actions |

**Look inside.** Inspect local storage and queue consumers without printing credentials. Use the project kubeconfig exported above:

```sh
kubectl exec -n asl deploy/redis -- sh -c \
  'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ZREVRANGE asl:executions:index 0 2'
kubectl exec -n asl deploy/rabbitmq -- rabbitmqctl -q list_queues name messages consumers
```

The first lists the three latest execution IDs. The second shows queue depth and consumer counts: the router consumes `asl.commands` and `asl.task.results`; each `asl.fn.orders.*` queue has its own source adapter configured with parallelism 4. An upgraded cluster may also retain queues from earlier deployments.

## 05 · Follow an order through the workflow

Open the default order definition and choose **Run scenario** above **JSON input**. Each preset prepares an input and previews its key states and expected outcome; **Start execution** launches it. Presets change only the input, never your ASL. The workflow validates the order ID and assesses risk. Manual review can approve or reject a high-risk order.

![Figure 6. Fulfillment after risk approval. The lower row shows where the workflow stops, compensates for earlier work, or joins the successful branches.](assets/studio/order-flow.svg)

**Map is for items; Parallel is for different actions.** `ReserveItems` runs the same processor for each entry in `$.items`, allowing two iterations at once. Results go into `$.stock` in item order. `Finalize` starts two different branches with the same input. It joins them and writes their outputs to `$.finalization` in branch order, not completion order.

| Choose this scenario | Prepared input flag | What to look for |
|---|---|---|
| Successful order | All availability flags `true` | Both branches under `Finalize` succeed. |
| Out of stock | `"stockAvailable": false` | The Map fails before payment starts. |
| Payment declined | `"paymentApproved": false` | Stock is released before `PaymentDeclined`. |
| Shipping failed | `"shippingAvailable": false` | `VoidPayment` runs **before** stock is released. |

Also try **Manual review approved**, **Manual review rejected**, or **Missing order ID**. Editing the JSON selects **Custom JSON input**. Compensation is explicit, not an automatic rollback: a payment Task can complete normally while its business result sends the following `Choice` down the failure path.

## 06 · Reopen and read an execution

Under the graph, **Execution list → Recent runs** shows up to 100 runs from Redis. Choose a card to load that run's graph, events and step history without starting a new order. The card shows the current or final state and status; use the ID to distinguish runs that ended at the same state. **Refresh list** reloads the cards.

![Figure 7. Recent runs from the local cluster. Finalize appears on several successful cards; ReserveItems and PaymentDeclined identify different failure points.](assets/studio/recent-executions.png)

Switch the graph to **Execution** to see the definition saved with the run. **Definition** shows the editable draft, which may have changed since then. **Find current** centres the active or final state. Use **Detach** to inspect a large graph in a separate window without losing the selected execution.

![Figure 8. A recorded successful execution in the detached graph. NotifyCustomer and PublishConfirmation are marked SUCCEEDED and meet at Join branches.](assets/studio/parallel-success.png)

This run recorded **21 completed state visits and 81 events**. An event is not a step: a single Task can generate separate entries for state entry, queue submission, handler start, handler completion and state exit.

## 07 · Diagnose a failed Map iteration

Select a failed **ReserveItems** run. Start at the bottom of **Event log** and work backwards from `ExecutionFailed`. In the captured run, `MapStateFailed` identifies the parent. `MapIterationFailed` points to item **0**, and `MapIterationAborted` identifies item **1** as interrupted, not as a second stock failure.

![Figure 9. The end of the recorded event log: the failed and aborted iterations are followed by MapStateFailed and ExecutionFailed.](assets/studio/map-failure-events.png)

In **Execution details → State history**, expand the failed **ReserveItems** row. Its **Input** records `stockAvailable: false`; its **Error** records `Order.OutOfStock` and the cause. To trace the decision, inspect `ReserveItem` and `CheckItemStock` with the path `ReserveItems[0]`. The action returned a reservation result; it was the workflow's `Choice` and `Fail` states that turned that result into an execution failure.

![Figure 10. The expanded Map visit shows its input and recorded business error. The hashes in the header identify snapshots; the JSON explains the failure.](assets/studio/map-failure-details.png)

**Use the right evidence.** The graph shows *where* the run went, the event log shows *in what order*, and state history shows *which values* each visit received and produced. Redis retains the latest 1,000 execution events; very long runs may no longer show early events. The studio implements an ASL subset, not AWS Step Functions: inline Map and Parallel are supported; `Retry`, `Catch`, `Wait` and Distributed Map are not.
