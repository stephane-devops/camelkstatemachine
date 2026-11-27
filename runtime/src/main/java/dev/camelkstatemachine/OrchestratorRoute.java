// camel-k: dependency=camel:platform-http
// camel-k: dependency=camel:spring-rabbitmq
// camel-k: dependency=mvn:redis.clients:jedis:5.2.0
// camel-k: dependency=mvn:com.fasterxml.jackson.core:jackson-databind:2.18.2
package dev.camelkstatemachine;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.camel.Exchange;
import org.apache.camel.builder.RouteBuilder;
import org.apache.camel.model.rest.RestBindingMode;
import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.MessageDeliveryMode;
import org.springframework.amqp.core.Queue;
import org.springframework.amqp.core.TopicExchange;
import org.springframework.amqp.rabbit.connection.CachingConnectionFactory;
import org.springframework.amqp.rabbit.core.RabbitAdmin;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class OrchestratorRoute extends RouteBuilder {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final AslRouter router = new AslRouter();
    private ExecutionStore store;
    private CachingConnectionFactory rabbit;

    @Override
    public void configure() {
        String redisHost = env("REDIS_HOST", "redis");
        int redisPort = Integer.parseInt(env("REDIS_PORT", "6379"));
        String redisPassword = env("REDIS_PASSWORD", "");
        store = new ExecutionStore(redisHost, redisPort, redisPassword);

        rabbit = new CachingConnectionFactory(env("RABBITMQ_HOST", "rabbitmq"), Integer.parseInt(env("RABBITMQ_PORT", "5672")));
        rabbit.setUsername(env("RABBITMQ_USER", "studio"));
        rabbit.setPassword(env("RABBITMQ_PASSWORD", "studio-local"));
        RabbitAdmin admin = new RabbitAdmin(rabbit);
        TopicExchange exchange = new TopicExchange("asl", true, false);
        admin.declareExchange(exchange);
        declareQueue(admin, exchange, "asl.commands");
        declareQueue(admin, exchange, "asl.task.results");

        getContext().getRegistry().bind("aslRabbit", rabbit);
        restConfiguration().component("platform-http").port(8080).bindingMode(RestBindingMode.off);
        rest("/api").consumes("application/json").produces("application/json")
                .post("/executions").to("direct:start")
                .get("/executions").to("direct:list")
                .get("/executions/{id}").to("direct:read");

        onException(IllegalArgumentException.class)
                .handled(true)
                .setHeader(Exchange.HTTP_RESPONSE_CODE, constant(400))
                .process(ex -> ex.getMessage().setBody(JSON.writeValueAsString(
                        JSON.createObjectNode().put("message", ex.getProperty(Exchange.EXCEPTION_CAUGHT, Exception.class).getMessage()))));
        onException(Exception.class)
                .handled(true)
                .setHeader(Exchange.HTTP_RESPONSE_CODE, constant(500))
                .process(ex -> ex.getMessage().setBody("{\"message\":\"Internal ASL router error.\"}"));

        from("direct:start")
                .process(ex -> {
                    JsonNode request = JSON.readTree(ex.getMessage().getBody(String.class));
                    ObjectNode definition = objectRequired(request, "definition");
                    router.validate(definition);
                    JsonNode input = request.has("input") ? request.path("input").deepCopy() : JSON.createObjectNode();
                    String startAt = textRequired(definition, "StartAt");
                    String id = UUID.randomUUID().toString();
                    ObjectNode payload = JSON.createObjectNode();
                    payload.set("definition", definition);
                    payload.put("definitionVersion", sha256(definition));
                    ObjectNode execution = JSON.createObjectNode();
                    execution.put("id", id);
                    execution.put("currentState", startAt);
                    execution.put("revision", 0);
                    execution.put("status", "RUNNING");
                    payload.set("execution", execution);
                    payload.set("data", input);
                    payload.set("history", JSON.createArrayNode());
                    ObjectNode message = advanceMessage(id, new AslRouter.Advance("t0", 0));
                    ObjectNode started = JSON.createObjectNode();
                    started.put("type", "ExecutionStarted");
                    started.put("source", "camel-k");
                    started.put("state", startAt);
                    started.put("definitionVersion", payload.path("definitionVersion").asText());
                    stamp(List.of(started), 0);
                    store.start(payload, message, started);
                    ex.getMessage().setHeader(Exchange.HTTP_RESPONSE_CODE, 202);
                    ObjectNode body = payload.deepCopy();
                    body.set("events", JSON.createArrayNode().add(started));
                    ex.getMessage().setBody(body);
                })
                .marshal().json();

        from("direct:list")
                .process(ex -> ex.getMessage().setBody(store.list()))
                .marshal().json();

        from("direct:read")
                .process(ex -> {
                    String id = ex.getMessage().getHeader("id", String.class);
                    ObjectNode payload = store.read(id);
                    if (payload == null) {
                        ex.getMessage().setHeader(Exchange.HTTP_RESPONSE_CODE, 404);
                        ex.getMessage().setBody(JSON.createObjectNode().put("message", "Execution not found."));
                    } else {
                        payload.set("events", store.events(id));
                        ex.getMessage().setBody(payload);
                    }
                })
                .marshal().json();

        from("spring-rabbitmq:asl?queues=asl.commands&routingKey=asl.commands&connectionFactory=#aslRabbit&autoDeclare=false")
                .process(ex -> processAdvance(ex.getMessage().getBody(String.class)))
                .filter(body().isNotNull())
                .to("log:asl.transition?level=DEBUG");

        from("spring-rabbitmq:asl?queues=asl.task.results&routingKey=asl.task.results&connectionFactory=#aslRabbit&autoDeclare=false")
                .process(ex -> processTaskResult(ex.getMessage().getBody(String.class)))
                .filter(body().isNotNull())
                .to("log:asl.task-result?level=DEBUG");

        from("timer:asl-outbox?period=250")
                .process(ex -> ex.getMessage().setBody(store.claimOutbox()))
                .filter(body().isNotNull())
                .process(ex -> {
                    String item = ex.getMessage().getBody(String.class);
                    ObjectNode message = (ObjectNode) JSON.readTree(item);
                    String type = message.path("type").asText();
                    if ("advance".equals(type)) {
                        ex.getMessage().setHeader("outboxItem", item);
                        ex.getMessage().setBody(item);
                        ex.getMessage().setHeader("routeKey", "asl.commands");
                    } else if ("task".equals(type)) {
                        String resource = message.path("resource").asText();
                        if (!resource.matches("[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}")) {
                            throw new IllegalArgumentException("Invalid Task resource.");
                        }
                        String routeKey = "asl.fn." + resource.replace(':', '.');
                        declareQueue(admin, exchange, routeKey);
                        // Logged before publishing so it always precedes the worker's TaskStarted event.
                        ObjectNode submitted = JSON.createObjectNode();
                        submitted.put("type", "TaskSubmitted");
                        submitted.put("source", "rabbitmq");
                        submitted.put("state", message.path("state").asText());
                        submitted.put("resource", resource);
                        submitted.put("queue", routeKey);
                        if (!message.path("path").asText("").isEmpty()) submitted.put("path", message.path("path").asText());
                        stamp(List.of(submitted), message.path("expectedRevision").asLong());
                        store.appendEventOnce(message.path("executionId").asText(),
                                "submitted:" + message.path("idempotencyKey").asText(), submitted);
                        ex.getMessage().setHeader("outboxItem", item);
                        ex.getMessage().setBody(item);
                        ex.getMessage().setHeader("routeKey", routeKey);
                    } else throw new IllegalArgumentException("Unknown outbox message type: " + type);
                    ex.getMessage().setHeader("CamelSpringRabbitmqRoutingOverrideKey",
                            ex.getMessage().getHeader("routeKey", String.class));
                    ex.getMessage().setHeader("CamelSpringRabbitmqDeliveryMode", MessageDeliveryMode.PERSISTENT);
                })
                .to("spring-rabbitmq:asl?connectionFactory=#aslRabbit&autoDeclare=false&routingKey=asl.commands")
                .process(ex -> store.acknowledgeOutbox(ex.getMessage().getHeader("outboxItem", String.class)));

        store.recoverProcessingOutbox();
    }

    private static final int MAX_COMMIT_ATTEMPTS = 20;

    /** Runs one thread's current state. Stale or replayed messages are ignored; revision conflicts are retried. */
    private void processAdvance(String encoded) throws Exception {
        ObjectNode command = (ObjectNode) JSON.readTree(encoded);
        String id = textRequired(command, "executionId");
        String threadId = command.path("threadId").asText("");
        for (int attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
            ObjectNode payload = store.read(id);
            if (payload == null) return;
            long revision = payload.path("execution").path("revision").asLong();
            if (threadId.isEmpty()) {
                // Message written before threads existed: only valid for the exact revision it was created for.
                if (revision != command.path("expectedRevision").asLong(-1)
                        || !"RUNNING".equals(payload.path("execution").path("status").asText())) return;
            } else if (!router.isRunnable(payload, threadId, command.path("expectedStep").asLong(-1))) return;
            AslRouter.Transition transition = router.advance(payload, threadId.isEmpty() ? "t0" : threadId);
            if (commit(id, revision, transition, List.of())) return;
        }
        throw new IllegalStateException("Revision conflict while advancing execution " + id + ".");
    }

    private void processTaskResult(String encoded) throws Exception {
        ObjectNode response = (ObjectNode) JSON.readTree(encoded);
        String id = textRequired(response, "executionId");
        String key = textRequired(response, "idempotencyKey");
        boolean failed = response.path("error").isObject();
        for (int attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
            ObjectNode payload = store.read(id);
            if (payload == null) return;
            ObjectNode pending = router.pendingTask(payload, key);
            if (pending == null) return;
            long revision = payload.path("execution").path("revision").asLong();
            AslRouter.Transition transition = router.completeTask(payload, key,
                    response.path("result"),
                    failed ? response.path("error").path("Error").asText("Task.Failed") : null,
                    failed ? response.path("error").path("Cause").asText("") : null);
            if (commit(id, revision, transition, workerEvents(pending, response.path("worker"), failed, response.path("error")))) return;
        }
        throw new IllegalStateException("Revision conflict while applying task result for " + id + ".");
    }

    /** Commits a transition with its outbox messages: the Task to submit and one advance per scheduled thread. */
    private boolean commit(String id, long expectedRevision, AslRouter.Transition transition, List<ObjectNode> leadingEvents) {
        ObjectNode next = transition.payload();
        long revision = next.path("execution").path("revision").asLong();
        List<ObjectNode> outbox = new ArrayList<>();
        AslRouter.TaskRequest task = transition.taskRequest();
        if (task != null) {
            ObjectNode message = JSON.createObjectNode();
            message.put("type", "task");
            message.put("executionId", id);
            message.put("expectedRevision", revision);
            message.put("resource", task.resource());
            message.put("state", task.state());
            message.put("threadId", task.threadId());
            if (!task.path().isEmpty()) message.put("path", task.path());
            message.put("idempotencyKey", task.idempotencyKey());
            message.set("input", task.input());
            outbox.add(message);
        }
        for (AslRouter.Advance advance : transition.advances()) outbox.add(advanceMessage(id, advance));
        List<ObjectNode> events = new ArrayList<>(leadingEvents);
        events.addAll(transition.events());
        return store.commit(id, expectedRevision, next, outbox, transition.steps(), stamp(events, revision));
    }

    /** TaskStarted and TaskSucceeded/TaskFailed use the Knative worker's own clock when it reports one. */
    private List<ObjectNode> workerEvents(ObjectNode pending, JsonNode worker, boolean failed, JsonNode error) {
        List<ObjectNode> events = new ArrayList<>();
        long startedAt = worker.path("startedAt").asLong(0);
        long finishedAt = worker.path("finishedAt").asLong(0);
        String function = worker.path("service").asText("");
        if (startedAt > 0) {
            ObjectNode started = taskEvent("TaskStarted", pending, function, worker);
            started.put("timestamp", startedAt);
            events.add(started);
        }
        ObjectNode outcome = taskEvent(failed ? "TaskFailed" : "TaskSucceeded", pending, function, worker);
        if (finishedAt > 0) outcome.put("timestamp", finishedAt);
        if (startedAt > 0 && finishedAt >= startedAt) outcome.put("durationMs", finishedAt - startedAt);
        if (failed) {
            outcome.put("error", error.path("Error").asText("Task.Failed"));
            outcome.put("cause", error.path("Cause").asText(""));
        }
        events.add(outcome);
        return events;
    }

    private ObjectNode taskEvent(String type, ObjectNode pending, String function, JsonNode worker) {
        ObjectNode event = JSON.createObjectNode();
        event.put("type", type);
        event.put("source", "knative");
        event.put("state", pending.path("state").asText());
        event.put("resource", pending.path("resource").asText());
        if (!pending.path("path").asText("").isEmpty()) event.put("path", pending.path("path").asText());
        if (!function.isBlank()) event.put("function", function);
        if (worker.path("revision").isTextual()) event.put("functionRevision", worker.path("revision").asText());
        return event;
    }

    private static List<ObjectNode> stamp(List<ObjectNode> events, long revision) {
        long now = System.currentTimeMillis();
        for (ObjectNode event : events) {
            if (!event.has("timestamp")) event.put("timestamp", now);
            event.put("revision", revision);
        }
        return events;
    }

    private ObjectNode advanceMessage(String id, AslRouter.Advance advance) {
        ObjectNode message = JSON.createObjectNode();
        message.put("type", "advance");
        message.put("executionId", id);
        message.put("threadId", advance.threadId());
        message.put("expectedStep", advance.step());
        return message;
    }

    private void declareQueue(RabbitAdmin admin, TopicExchange exchange, String name) {
        admin.declareQueue(new Queue(name, true, false, false));
        admin.declareBinding(BindingBuilder.bind(new Queue(name, true)).to(exchange).with(name));
    }

    private static ObjectNode objectRequired(JsonNode node, String name) {
        if (!node.path(name).isObject()) throw new IllegalArgumentException("Expected a JSON object: " + name);
        return (ObjectNode) node.path(name).deepCopy();
    }

    private static String textRequired(JsonNode node, String name) {
        if (!node.path(name).isTextual() || node.path(name).asText().isBlank()) {
            throw new IllegalArgumentException("Expected non-empty text:" + name);
        }
        return node.path(name).asText();
    }

    private static String sha256(JsonNode node) throws Exception {
        byte[] bytes = JSON.writeValueAsBytes(node);
        return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
