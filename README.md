# Camel K State Machine

A local workflow studio for Amazon States Language (ASL). Edit a definition in Electron, see its state graph immediately, then run it on a dedicated `kind` cluster using Apache Camel K, RabbitMQ, Knative and Redis. No AWS account or cloud service is required.

**Illustrated field guide:** [Read the Markdown guide](docs/studio-guide.md) or [download the PDF](docs/studio-guide.pdf). It includes stack diagrams (layers, Kubernetes namespaces, the `k8s:up` bootstrap and one Task through Camel K, RabbitMQ and Redis) and a walkthrough of two recorded order executions.

## Open the studio

To edit and visualize definitions, you only need Node.js 22.22+ and the project dependencies:

```sh
cd ~/camelkstatemachine
npm install
npm start
```

Choose **Open studio** (or press Escape) on the welcome screen. The welcome animation illustrates three sample orders and uses a simulated event log, not cluster data; the studio's **Event log** shows the real events of a run. Use the studio logo to reopen it. The animation can be paused and starts paused when reduced motion is enabled.

## Explore a state machine

- **Definition** draws every state in the ASL editor, starting at `StartAt`. Arrows show `Next`, numbered `Choices` in declaration order, and `Default`. Terminal states are marked **End**. A `Parallel` or `Map` state is drawn as a dashed container: the state at the top, one lane per branch (**Branch 1**, **Branch 2**…) or a single **Each item** lane for the Map item processor, and a **Join branches** or **Collect results** node that leads to its `Next`. The graph updates as you edit; invalid JSON or a missing transition target replaces the diagram with an explanation.
- Drag the canvas to pan, and scroll or pinch to zoom at the pointer. With the canvas focused, the arrow keys pan (hold Shift for larger steps), `+` and `-` zoom, and `0` fits. **Fit graph** shows the whole machine, and **Find current** jumps to the run's current or final state. During a run, **Follow** re-centres the diagram on each new active state at a readable size; clear it to keep your own view.
- **Detach ⧉** moves the diagram into its own window, which you can place on another screen. It mirrors the studio's draft and executions live, keeps its own **Definition**/**Execution** switch, and returns to the studio with **Attach to studio**, with **Attach here** in the studio, or when you close it. Closing the studio also closes it.
- Click a state (or focus it and press Enter) to inspect its ASL, including the conditions behind its numbered rules. The graph shows structure; the router validates the full supported ASL subset before it starts a run.
- **Start execution** runs the current definition with the supplied JSON input and switches the graph to **Execution**. This view uses the run's immutable definition. Node labels show the current, waiting, completed or failed states from the router; states on untaken branches remain unmarked. Parallel branches and Map iterations run at the same time, so several states can be active; a state reached by several Map iterations shows a count such as `WAITING_TASK ×2`, and a Parallel or Map waiting for its branches is drawn with a dashed border. **Follow** and **Find current** go to the innermost active state. Editing the definition switches back to the draft without changing the execution. The payload and chronological state history appear below the graph. Click a state in **State history** to expand its input, task call (resource, function, revision, duration), result, error and output.
- **Run scenario**, above **JSON input**, prepares a complete example input and previews the key states and expected outcome. Choose a preset, then click **Start execution**. Choosing a preset does not start a run or replace your ASL; the preview describes the included order workflow, not arbitrary custom definitions. Editing the JSON switches to **Custom JSON input**. Switching presets resets all input fields, so a previous failure flag cannot leak into the next scenario.
- **Execution list** shows the 100 most recent runs, including their status, current/final state and start time. Select a run to reopen its graph, event log and state details; use **Refresh list** to reload. Redis indexes new runs and indexes existing runs once when the list is first requested.
- **Event log** follows the run live, beside the graph on wide windows and below it otherwise. Each row shows the time since `ExecutionStarted`, the component that recorded it (`camel-k`, `rabbitmq`, `knative` or `redis`) and an AWS Step Functions–style history event. Hover a time to see the clock time. The log stays at the latest event unless you scroll up.

The default [order workflow](examples/orders.asl.json) reserves stock for each line of `items` with a `Map` state (at most two lines at a time), authorizes payment, creates a shipment, then notifies the customer and publishes the confirmation in a `Parallel` state. Each Task names its feature directly in the ASL `Resource`, for example `orders:reserve-stock`; the payload contains business data only.

| Run scenario | Key path in the order workflow | Outcome |
| --- | --- | --- |
| Successful order | Reserve items, approve payment, create shipment, join both finalization branches | `SUCCEEDED` |
| Manual review approved | High risk → `ManualReview` → approval → normal fulfillment | `SUCCEEDED` |
| Manual review rejected | High risk → `ManualReview` → `RiskRejected`, before stock or payment | `Order.RiskRejected` |
| Out of stock | An item fails inside `ReserveItems`; the Map fails before payment | `Order.OutOfStock` |
| Payment declined | `ReleaseStockAfterDecline` → `PaymentDeclined` | `Order.PaymentDeclined` |
| Shipping failed | `VoidPayment` → `ReleaseStockAfterShippingFailure` → `ShippingFailed` | `Order.ShippingFailed` |
| Missing order ID | `ValidateOrder` → `InvalidOrder`; no action service called | `Order.Invalid` |

Inputs remain editable: `riskCode: "ELEVÉ"` enters manual review, `manualReviewApproved: false` rejects it, and the `stockAvailable`, `paymentApproved` and `shippingAvailable` flags select the other failure paths.

## Run on the local cluster

Install Java 21+, Maven, Docker, `kind` and `kubectl`. Start Docker, then run:

```sh
npm run k8s:up
npm start
```

The setup verifies and installs Camel K CLI 2.11.0 under `.tools/`, creates a local registry and the dedicated `kind-camelkstatemachine` context, and deploys RabbitMQ, Redis, Knative, the Camel K router and ten independently addressable order-action services. Each service has its own Knative Service, autoscaling/revision lifecycle, RabbitMQ queue and RabbitMQSource; they share a container image and Redis-backed idempotency/event store. The kubeconfig (`.kube/config`) is separate from other local projects. Electron forwards `127.0.0.1:8080` to the router service. The first setup downloads pinned images and manifests and can take several minutes. Rerun `k8s:up` to deploy updated router source and function services to an existing cluster.

The RabbitMQ source needs the `queues`, `exchanges` and `bindings` CRDs from RabbitMQ Messaging Topology Operator 1.20.6. Setup applies just those CRDs, not the operator or Cert Manager, and waits for the source and its adapter to become ready.

```sh
npm run k8s:status
npm run k8s:down
```

`k8s:down` stops the local node and registry without deleting the cluster, persistent volume claims or data. Keep the generated `.env`: RabbitMQ and Redis use its credentials when their volumes are first initialized. Do not use `kind delete cluster` to stop the studio.

## Execution and recovery

ASL defines the business transitions. A single generic Camel K integration interprets them; there is no separate integration per workflow. RabbitMQ carries commands and task responses, with a dedicated task queue for each `service:action` resource. Each action service handles one business capability; the sample handlers simulate business effects in Redis. Redis stores each execution's definition and version, current state, business data, revision and append-only history. Each completed state visit records JSON snapshots and SHA-256 input/output hashes (object keys are sorted before hashing). Hashes identify snapshots; they cannot replace the data needed for recovery.

Each Parallel branch and Map iteration runs as its own thread in the execution, with its own data and step counter (`threads` in the payload, `execution.activeStates` for the running states). The router schedules every runnable thread with its own RabbitMQ message, so branches advance concurrently and their Tasks run on the action services at the same time. Concurrent transitions on the same execution are serialized by the Redis revision check and retried. History records, events and Task requests from a branch or iteration carry a `path`, for example `Finalize[1]` or `Fulfil[0]/Lines[2]`.

Delivery is **at least once**. Redis commits the new revision and outgoing message to an outbox together; Camel publishes the message to RabbitMQ separately. Revision checks reject stale transitions. The demo worker commits its simulated effect and idempotency result atomically in Redis so replaying a task with the same key does not repeat the effect. This is not an exactly-once guarantee for a real external service.

### Execution events

Redis also keeps an ordered event list for each execution, returned as `events` by `GET /api/executions/{id}` (the `POST` response contains `ExecutionStarted`). Event names follow AWS Step Functions execution history:

| Event | Recorded by | Details |
| --- | --- | --- |
| `ExecutionStarted` | `camel-k` | `StartAt` state and definition version |
| `<Type>StateEntered`, `<Type>StateExited` | `camel-k`, `redis` | One per state visit; exits carry input/output hashes, `ChoiceStateExited` the chosen `next` state |
| `TaskSubmitted` | `rabbitmq` | Task queue, for example `asl.fn.orders.reserve-stock` |
| `TaskStarted`, `TaskSucceeded`, `TaskFailed` | `knative` | Action service and revision, with the handler's start/end times and `durationMs` |
| `ParallelStateStarted`, `MapStateStarted` | `camel-k` | Number of `branches`, or `length` of the item array |
| `MapIterationStarted`, `MapIterationSucceeded`, `MapIterationFailed`, `MapIterationAborted` | `camel-k` | Item `index`; failures carry `error`/`cause`, other running iterations are aborted |
| `ParallelStateSucceeded`, `ParallelStateFailed`, `MapStateSucceeded`, `MapStateFailed` | `camel-k` | All branches or iterations finished, or the first failure with its `error`/`cause` |
| `ExecutionSucceeded`, `ExecutionFailed` | `camel-k` | Final state, output hash or `Error`/`Cause` |

Every event has `type`, `source`, `state`, `timestamp` (epoch milliseconds) and the execution `revision` it belongs to. Events from inside a branch or iteration also have its `path`. Router events are committed with the transition they describe, so a stale or replayed transition adds none. `TaskSubmitted` is recorded once per idempotency key, just before the RabbitMQ publish; if that publish fails and is retried, the event precedes the successful delivery. Only the latest 1,000 events are kept per execution.

## Supported ASL

| State | Supported behavior |
| --- | --- |
| `Pass` | `Result`, `ResultPath`, `Next` or `End: true` |
| `Choice` | `Choices` and `Default`; `And`, `Or`, `Not`, `IsPresent`, `StringEquals`, `BooleanEquals`, `NumericEquals`, `NumericGreaterThan`, `NumericGreaterThanEquals` |
| `Task` | `Resource: "orders:action"` for a deployed action (`orders:register`, `orders:reserve-stock`, `orders:authorize-payment`, etc.); `Parameters.Payload` contains the JSON input for that action |
| `Succeed`, `Fail` | Terminal success or failure; `Fail` supports `Error` and `Cause` |
| `Parallel` | `Branches` (each with `StartAt` and `States`), `ResultPath`, `Next` or `End: true`. Every branch receives the state input; the output is the array of branch outputs in branch order |
| `Map` | Inline mode: `ItemProcessor` (`ProcessorConfig.Mode` `INLINE`) or the older `Iterator`, `ItemsPath` (a simple path, default `$`), `ItemSelector`, `MaxConcurrency` (`0` = unlimited), `ResultPath`, `Next` or `End: true`. The output is the array of iteration outputs in item order |

`ResultPath` accepts `$`, `null` or a simple object path such as `$.result`. `ItemSelector` values ending in `.$` read the state input (`$.orderId`) or the current item (`$$.Map.Item.Value`, `$$.Map.Item.Value.sku`, `$$.Map.Item.Index`). Transitions stay inside their branch or item processor, and state names must be unique across the whole machine. A failure in one branch or iteration fails the `Parallel` or `Map` state and, because `Catch` is not supported, the execution; results that arrive afterwards are ignored. Only the ten order actions deployed by this project are valid Task resources. Unsupported features such as `Wait`, `Retry`, `Catch`, `InputPath`, `OutputPath`, `Parameters` and `ResultSelector` on Parallel/Map, Map `ItemReader`/`ItemBatcher`/`ResultWriter`/`ToleratedFailure*` and the `DISTRIBUTED` Map mode are rejected by the router.

## Development

```sh
npm test                    # Worker and graph model tests
npm run ui:test             # Build and exercise the Electron studio
mvn -q -f runtime/pom.xml test  # ASL router tests
```

The icon source is `app/ui/src/assets/icone.svg`. After editing it, run `npm run icon` to regenerate the Electron PNG. This requires `rsvg-convert` (`brew install librsvg` on macOS).
