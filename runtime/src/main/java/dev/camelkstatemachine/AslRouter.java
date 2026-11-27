package dev.camelkstatemachine;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * Pure ASL transition reducer. Camel K routes call this reducer between durable
 * message boundaries; it performs no I/O and therefore can be replayed safely.
 *
 * <p>An execution is a tree of threads stored in {@code payload.threads}. The root thread
 * {@code t0} runs the top-level states; each Parallel branch and each Map iteration runs in a
 * child thread. Every call handles one thread and returns the follow-up work for each thread
 * ({@link Advance}) or the Task to submit ({@link TaskRequest}).
 */
public final class AslRouter {
    private static final Set<String> TASK_RESOURCES = Set.of(
            "orders:register",
            "orders:assess-risk",
            "orders:manual-review",
            "orders:reserve-stock",
            "orders:authorize-payment",
            "orders:release-stock",
            "orders:create-shipment",
            "orders:void-payment",
            "orders:notify-customer",
            "orders:publish-confirmation");
    private static final ObjectMapper JSON = new ObjectMapper()
            .configure(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY, true)
            .configure(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS, true);
    private static final String ROOT = "t0";
    private static final Set<String> TERMINAL = Set.of("SUCCEEDED", "FAILED");
    private static final String SIMPLE_PATH = "\\$(?:\\.[A-Za-z0-9_-]+)*";
    private static final String MAP_CONTEXT_PATH = "\\$\\$\\.Map\\.Item\\.(?:Index|Value(?:\\.[A-Za-z0-9_-]+)*)";

    /**
     * {@code events} follow AWS Step Functions history event names. They carry no timestamp:
     * the Camel K route stamps them when it commits the transition. {@code steps} are the state
     * visit records (started or completed) written by this transition.
     */
    public record Transition(ObjectNode payload, TaskRequest taskRequest, List<ObjectNode> events,
                             List<Advance> advances, List<ObjectNode> steps) {}
    public record TaskRequest(String threadId, String path, String state, String resource, JsonNode input,
                              String idempotencyKey) {}
    /** Asks the orchestrator to run the current state of {@code threadId} once its step is still {@code step}. */
    public record Advance(String threadId, long step) {}
    private record StateRef(String name, ObjectNode state, ObjectNode scope) {}

    public void validate(ObjectNode definition) {
        rejectUnknown(definition, Set.of("Comment", "StartAt", "States", "Version"), "ASL definition");
        validateMachine(definition, null, new HashSet<>());
    }

    private void validateMachine(ObjectNode machine, String scope, Set<String> names) {
        String startAt = requiredText(machine, "StartAt");
        ObjectNode states = requiredObject(machine, "States");
        if (states.isEmpty() || !states.has(startAt)) {
            throw new IllegalArgumentException("StartAt must reference an existing state" + (scope == null ? "." : " in " + scope + "."));
        }

        Iterator<Map.Entry<String, JsonNode>> entries = states.fields();
        while (entries.hasNext()) {
            Map.Entry<String, JsonNode> entry = entries.next();
            String name = entry.getKey();
            if (!names.add(name)) throw new IllegalArgumentException("State names must be unique across the state machine: " + name);
            if (!entry.getValue().isObject()) throw new IllegalArgumentException("Invalid state: " + name);
            ObjectNode state = (ObjectNode) entry.getValue();
            String type = requiredText(state, "Type");
            Set<String> allowed = switch (type) {
                case "Pass" -> Set.of("Type", "Comment", "Result", "ResultPath", "Next", "End");
                case "Task" -> Set.of("Type", "Comment", "Resource", "Parameters", "ResultPath", "Next", "End");
                case "Choice" -> Set.of("Type", "Comment", "Choices", "Default");
                case "Parallel" -> Set.of("Type", "Comment", "Branches", "ResultPath", "Next", "End");
                case "Map" -> Set.of("Type", "Comment", "ItemsPath", "ItemSelector", "ItemProcessor", "Iterator",
                        "MaxConcurrency", "ResultPath", "Next", "End");
                case "Succeed" -> Set.of("Type", "Comment");
                case "Fail" -> Set.of("Type", "Comment", "Error", "Cause");
                default -> throw new IllegalArgumentException("Unsupported ASL state type: " + type);
            };
            rejectUnknown(state, allowed, "state " + name);
            if ("Choice".equals(type)) {
                if (!state.path("Choices").isArray() || !state.hasNonNull("Default")) {
                    throw new IllegalArgumentException("Choice requires Choices and Default: " + name);
                }
                for (JsonNode choice : state.path("Choices")) validateChoice(choice, states);
                requireTarget(state.path("Default").asText(), states);
                continue;
            }
            if ("Succeed".equals(type) || "Fail".equals(type)) continue;
            if (state.path("End").asBoolean(false) == state.hasNonNull("Next")) {
                throw new IllegalArgumentException("A state of type " + type + " must define either Next or End:true: " + name);
            }
            if (state.hasNonNull("Next")) requireTarget(state.path("Next").asText(), states);
            if (state.has("ResultPath")) validateResultPath(state.path("ResultPath"));
            switch (type) {
                case "Task" -> validateTask(name, state);
                case "Parallel" -> validateParallel(name, state, names);
                case "Map" -> validateMap(name, state, names);
                default -> { }
            }
        }
    }

    private void validateTask(String name, ObjectNode state) {
        String resource = requiredText(state, "Resource");
        if (!TASK_RESOURCES.contains(resource)) throw new IllegalArgumentException("Unsupported Task resource: " + resource);
        JsonNode parameters = state.path("Parameters");
        if (!parameters.isObject() || !parameters.path("Payload").isObject()) {
            throw new IllegalArgumentException("Task requires Parameters.Payload.");
        }
        rejectUnknown((ObjectNode) parameters, Set.of("Payload"), "Parameters of " + name);
    }

    private void validateParallel(String name, ObjectNode state, Set<String> names) {
        JsonNode branches = state.path("Branches");
        if (!branches.isArray() || branches.isEmpty()) throw new IllegalArgumentException("Parallel requires at least one branch: " + name);
        for (int i = 0; i < branches.size(); i++) {
            String scope = "branch " + i + " of " + name;
            if (!branches.get(i).isObject()) throw new IllegalArgumentException("Invalid " + scope + ".");
            ObjectNode branch = (ObjectNode) branches.get(i);
            rejectUnknown(branch, Set.of("Comment", "StartAt", "States"), scope);
            validateMachine(branch, scope, names);
        }
    }

    private void validateMap(String name, ObjectNode state, Set<String> names) {
        boolean processor = state.has("ItemProcessor");
        if (processor == state.has("Iterator")) {
            throw new IllegalArgumentException("Map requires exactly one of ItemProcessor or Iterator: " + name);
        }
        String field = processor ? "ItemProcessor" : "Iterator";
        String scope = field + " of " + name;
        if (!state.path(field).isObject()) throw new IllegalArgumentException(scope + " must be an object.");
        ObjectNode body = (ObjectNode) state.path(field);
        rejectUnknown(body, processor ? Set.of("ProcessorConfig", "StartAt", "States") : Set.of("StartAt", "States"), scope);
        if (body.has("ProcessorConfig")) {
            if (!body.path("ProcessorConfig").isObject()) throw new IllegalArgumentException("ProcessorConfig must be an object: " + name);
            ObjectNode config = (ObjectNode) body.path("ProcessorConfig");
            rejectUnknown(config, Set.of("Mode"), "ProcessorConfig of " + name);
            String mode = config.path("Mode").asText("INLINE");
            if (!"INLINE".equals(mode)) {
                throw new IllegalArgumentException("Unsupported Map ProcessorConfig.Mode: " + mode + " (only INLINE is supported).");
            }
        }
        if (state.has("ItemsPath") && (!state.path("ItemsPath").isTextual() || !state.path("ItemsPath").asText().matches(SIMPLE_PATH))) {
            throw new IllegalArgumentException("Unsupported ItemsPath: " + state.path("ItemsPath").asText());
        }
        if (state.has("ItemSelector")) {
            if (!state.path("ItemSelector").isObject()) throw new IllegalArgumentException("ItemSelector must be an object: " + name);
            validateSelector(state.path("ItemSelector"), "ItemSelector of " + name);
        }
        if (state.has("MaxConcurrency")) {
            JsonNode max = state.path("MaxConcurrency");
            if (!max.isIntegralNumber() || !max.canConvertToInt() || max.asInt() < 0) {
                throw new IllegalArgumentException("MaxConcurrency must be a non-negative integer: " + name);
            }
        }
        validateMachine(body, scope, names);
    }

    private void validateSelector(JsonNode template, String scope) {
        if (template.isArray()) template.forEach(item -> validateSelector(item, scope));
        if (!template.isObject()) return;
        template.fields().forEachRemaining(field -> {
            if (!field.getKey().endsWith(".$")) {
                validateSelector(field.getValue(), scope);
                return;
            }
            String path = field.getValue().asText("");
            if (!field.getValue().isTextual() || !(path.matches(SIMPLE_PATH) || path.matches(MAP_CONTEXT_PATH))) {
                throw new IllegalArgumentException("Unsupported JSONPath in " + scope + ": " + path);
            }
        });
    }

    /** Runs the current state of the root thread. */
    public Transition advance(ObjectNode payload) {
        return advance(payload, ROOT);
    }

    public Transition advance(ObjectNode payload, String threadId) {
        Run run = new Run(payload);
        run.advance(run.thread(threadId));
        return run.finish();
    }

    /** Applies the result of the only Task the execution is waiting for. */
    public Transition completeTask(ObjectNode payload, JsonNode result, String errorName, String cause) {
        return completeTask(payload, null, result, errorName, cause);
    }

    /** Applies the result of the Task identified by its idempotency key (the state visit ID). */
    public Transition completeTask(ObjectNode payload, String idempotencyKey, JsonNode result, String errorName, String cause) {
        Run run = new Run(payload);
        run.completeTask(run.waitingThread(idempotencyKey), result, errorName, cause);
        return run.finish();
    }

    /** True when an advance message for this thread and step is still current. */
    public boolean isRunnable(ObjectNode payload, String threadId, long expectedStep) {
        JsonNode thread = normalize(payload.deepCopy()).path("threads").path(threadId);
        return thread.isObject() && "RUNNING".equals(thread.path("status").asText())
                && thread.path("step").asLong(-1) == expectedStep;
    }

    /** The pending Task with this idempotency key, with its thread ID and path, or {@code null} if it is stale. */
    public ObjectNode pendingTask(ObjectNode payload, String idempotencyKey) {
        for (JsonNode thread : normalize(payload.deepCopy()).path("threads")) {
            JsonNode pending = thread.path("pendingTask");
            if ("WAITING_TASK".equals(thread.path("status").asText()) && pending.isObject()
                    && pending.path("visitId").asText().equals(idempotencyKey)) {
                ObjectNode copy = pending.deepCopy();
                copy.put("threadId", thread.path("id").asText());
                copy.put("path", thread.path("path").asText(""));
                return copy;
            }
        }
        return null;
    }

    /** Builds the root thread for payloads created before threads existed (or by tests). */
    private ObjectNode normalize(ObjectNode payload) {
        if (payload.path("threads").isObject()) return payload;
        ObjectNode execution = requiredObject(payload, "execution");
        ObjectNode root = JSON.createObjectNode();
        root.put("id", ROOT);
        root.put("path", "");
        root.put("state", requiredText(execution, "currentState"));
        root.put("status", execution.path("status").asText("RUNNING"));
        root.put("step", 0);
        if (payload.path("pendingTask").isObject()) root.set("pendingTask", payload.remove("pendingTask"));
        payload.putObject("threads").set(ROOT, root);
        payload.put("threadSeq", 1);
        return payload;
    }

    private Map<String, StateRef> index(ObjectNode definition) {
        Map<String, StateRef> index = new HashMap<>();
        indexStates(requiredObject(definition, "States"), index);
        return index;
    }

    private void indexStates(ObjectNode states, Map<String, StateRef> index) {
        states.fields().forEachRemaining(entry -> {
            if (!entry.getValue().isObject()) return;
            ObjectNode state = (ObjectNode) entry.getValue();
            if (index.putIfAbsent(entry.getKey(), new StateRef(entry.getKey(), state, states)) != null) {
                throw new IllegalArgumentException("State names must be unique across the state machine: " + entry.getKey());
            }
            for (JsonNode branch : state.path("Branches")) {
                if (branch.path("States").isObject()) indexStates((ObjectNode) branch.path("States"), index);
            }
            for (String field : List.of("ItemProcessor", "Iterator")) {
                if (state.path(field).path("States").isObject()) indexStates((ObjectNode) state.path(field).path("States"), index);
            }
        });
    }

    /** One reducer call: a mutable working copy of the payload and everything the call produces. */
    private final class Run {
        private final ObjectNode payload;
        private final ObjectNode execution;
        private final ObjectNode threads;
        private final ArrayNode history;
        private final Map<String, StateRef> states;
        private final String executionId;
        private final long revision;
        private final List<ObjectNode> events = new ArrayList<>();
        private final List<Advance> advances = new ArrayList<>();
        private final List<ObjectNode> steps = new ArrayList<>();
        private TaskRequest task;

        Run(ObjectNode source) {
            payload = normalize(source.deepCopy());
            execution = requiredObject(payload, "execution");
            threads = requiredObject(payload, "threads");
            history = ensureArray(payload, "history");
            states = index(requiredObject(payload, "definition"));
            executionId = execution.path("id").asText();
            revision = execution.path("revision").asLong();
            thread(ROOT).set("data", payload.has("data") ? payload.get("data") : JSON.nullNode());
        }

        ObjectNode thread(String id) {
            JsonNode thread = threads.get(id);
            if (thread == null || !thread.isObject()) throw new IllegalStateException("Unknown execution thread: " + id);
            return (ObjectNode) thread;
        }

        ObjectNode waitingThread(String idempotencyKey) {
            List<ObjectNode> waiting = new ArrayList<>();
            for (JsonNode thread : threads) {
                if (!"WAITING_TASK".equals(thread.path("status").asText())) continue;
                if (idempotencyKey == null || idempotencyKey.equals(thread.path("pendingTask").path("visitId").asText())) {
                    waiting.add((ObjectNode) thread);
                }
            }
            if (waiting.size() != 1) throw new IllegalStateException("Execution is not waiting for a Task response.");
            return waiting.get(0);
        }

        StateRef state(String name) {
            StateRef ref = states.get(name);
            if (ref == null) throw new IllegalArgumentException("ASL state not found: " + name);
            return ref;
        }

        void advance(ObjectNode thread) {
            if (!"RUNNING".equals(thread.path("status").asText())) {
                throw new IllegalStateException("Execution thread is not running: " + id(thread));
            }
            StateRef ref = state(requiredText(thread, "state"));
            String type = requiredText(ref.state(), "Type");
            JsonNode input = thread.path("data").deepCopy();
            // At most one state visit starts per transition, so the revision makes the visit ID unique.
            String visitId = executionId + ":" + revision + ":" + ref.name();
            ObjectNode entered = event(type + "StateEntered", "camel-k", ref.name(), thread);
            entered.put("inputHash", sha256(input));
            if ("Task".equals(type)) entered.put("resource", requiredText(ref.state(), "Resource"));
            events.add(entered);
            switch (type) {
                case "Pass" -> finishState(thread, ref, visitId, input,
                        ref.state().has("Result") ? ref.state().path("Result") : input, null);
                case "Succeed" -> finishState(thread, ref, visitId, input, input, null);
                case "Choice" -> choose(thread, ref, visitId, input);
                case "Task" -> beginTask(thread, ref, visitId, input);
                case "Fail" -> {
                    record(thread, ref.name(), visitId, input, input, input, "FAILED");
                    failThread(thread, ref.name(),
                            ref.state().has("Error") ? ref.state().path("Error").asText() : null,
                            ref.state().has("Cause") ? ref.state().path("Cause").asText() : null);
                }
                case "Parallel" -> beginParallel(thread, ref, visitId, input);
                case "Map" -> beginMap(thread, ref, visitId, input);
                default -> throw new IllegalArgumentException("Unsupported ASL state type: " + type);
            }
        }

        void completeTask(ObjectNode thread, JsonNode result, String errorName, String cause) {
            ObjectNode pending = requiredObject(thread, "pendingTask");
            StateRef ref = state(requiredText(pending, "state"));
            if (!"Task".equals(ref.state().path("Type").asText())) {
                throw new IllegalStateException("Execution is not waiting for a Task response.");
            }
            JsonNode input = pending.path("stateInput").deepCopy();
            JsonNode taskInput = pending.path("input").deepCopy();
            String visitId = requiredText(pending, "visitId");
            thread.remove("pendingTask");
            thread.put("status", "RUNNING");
            if (errorName == null) {
                finishState(thread, ref, visitId, input, result, taskInput);
                return;
            }
            String reason = cause == null ? "" : cause;
            ObjectNode error = JSON.createObjectNode().put("Error", errorName).put("Cause", reason);
            ObjectNode record = record(thread, ref.name(), visitId, input, error, input, "FAILED");
            record.set("taskInput", taskInput);
            record.put("taskInputHash", sha256(taskInput));
            failThread(thread, ref.name(), errorName, reason);
        }

        private void choose(ObjectNode thread, StateRef ref, String visitId, JsonNode input) {
            JsonNode choices = ref.state().path("Choices");
            if (!choices.isArray()) throw new IllegalArgumentException("Choice is missing its Choices array: " + ref.name());
            String selected = null;
            for (JsonNode choice : choices) {
                if (matches(input, choice)) {
                    selected = requiredText(choice, "Next");
                    break;
                }
            }
            if (selected == null) selected = requiredText(ref.state(), "Default");
            requireTarget(selected, ref.scope());
            record(thread, ref.name(), visitId, input, input, input, "SUCCEEDED");
            thread.put("state", selected);
            schedule(thread);
            events.add(event("ChoiceStateExited", "camel-k", ref.name(), thread).put("next", selected));
        }

        private void beginTask(ObjectNode thread, StateRef ref, String visitId, JsonNode input) {
            String resource = requiredText(ref.state(), "Resource");
            if (!TASK_RESOURCES.contains(resource)) throw new IllegalArgumentException("Unsupported Task resource: " + resource);
            JsonNode parameters = ref.state().path("Parameters");
            if (!parameters.isObject() || !parameters.path("Payload").isObject()) {
                throw new IllegalArgumentException("Task requires Parameters.Payload.");
            }
            JsonNode taskInput = interpolate(parameters.path("Payload"), input, null);
            ObjectNode pending = JSON.createObjectNode();
            pending.put("visitId", visitId);
            pending.put("state", ref.name());
            pending.put("service", resource.substring(0, resource.indexOf(':')));
            pending.put("action", resource.substring(resource.indexOf(':') + 1));
            pending.put("resource", resource);
            pending.set("input", taskInput);
            pending.set("stateInput", input.deepCopy());
            pending.put("inputHash", sha256(input));
            pending.put("taskInputHash", sha256(taskInput));
            thread.set("pendingTask", pending);
            thread.put("status", "WAITING_TASK");
            ObjectNode step = startedStep(thread, ref.name(), visitId, input);
            step.set("taskInput", taskInput.deepCopy());
            step.put("taskInputHash", sha256(taskInput));
            task = new TaskRequest(id(thread), path(thread), ref.name(), resource, taskInput, visitId);
        }

        private void beginParallel(ObjectNode thread, StateRef ref, String visitId, JsonNode input) {
            JsonNode branches = ref.state().path("Branches");
            if (!branches.isArray() || branches.isEmpty()) throw new IllegalArgumentException("Parallel requires at least one branch: " + ref.name());
            beginJoin(thread, ref, "Parallel", visitId, input, branches.size());
            events.add(event("ParallelStateStarted", "camel-k", ref.name(), thread).put("branches", branches.size()));
            for (int i = 0; i < branches.size(); i++) {
                spawn(thread, ref.name(), i, requiredText(branches.get(i), "StartAt"), input.deepCopy());
            }
        }

        private void beginMap(ObjectNode thread, StateRef ref, String visitId, JsonNode input) {
            String itemsPath = ref.state().path("ItemsPath").asText("$");
            JsonNode items = readPath(input, itemsPath);
            if (!items.isArray()) {
                String cause = "ItemsPath " + itemsPath + " did not select a JSON array.";
                record(thread, ref.name(), visitId, input,
                        JSON.createObjectNode().put("Error", "States.Runtime").put("Cause", cause), input, "FAILED");
                events.add(event("MapStateFailed", "camel-k", ref.name(), thread)
                        .put("error", "States.Runtime").put("cause", cause));
                failThread(thread, ref.name(), "States.Runtime", cause);
                return;
            }
            ObjectNode join = beginJoin(thread, ref, "Map", visitId, input, items.size());
            join.set("items", items.deepCopy());
            join.put("next", 0);
            join.put("max", ref.state().path("MaxConcurrency").asInt(0));
            events.add(event("MapStateStarted", "camel-k", ref.name(), thread).put("length", items.size()));
            if (items.isEmpty()) completeJoin(thread);
            else startIterations(thread);
        }

        private ObjectNode beginJoin(ObjectNode thread, StateRef ref, String type, String visitId, JsonNode input, int total) {
            ObjectNode join = JSON.createObjectNode();
            join.put("type", type);
            join.put("state", ref.name());
            join.put("visitId", visitId);
            join.set("input", input.deepCopy());
            join.put("total", total);
            join.put("done", 0);
            ArrayNode results = join.putArray("results");
            for (int i = 0; i < total; i++) results.addNull();
            thread.set("join", join);
            thread.put("status", "WAITING_CHILDREN");
            startedStep(thread, ref.name(), visitId, input);
            return join;
        }

        /** Starts Map iterations until MaxConcurrency iterations run (0 means no limit). */
        private void startIterations(ObjectNode parent) {
            ObjectNode join = requiredObject(parent, "join");
            int total = join.path("total").asInt();
            int max = join.path("max").asInt(0);
            while (join.path("next").asInt() < total
                    && (max == 0 || join.path("next").asInt() - join.path("done").asInt() < max)) {
                int index = join.path("next").asInt();
                join.put("next", index + 1);
                StateRef ref = state(join.path("state").asText());
                JsonNode item = join.path("items").get(index);
                JsonNode data = item.deepCopy();
                if (ref.state().path("ItemSelector").isObject()) {
                    ObjectNode context = JSON.createObjectNode();
                    ObjectNode current = context.putObject("Map").putObject("Item");
                    current.put("Index", index);
                    current.set("Value", item.deepCopy());
                    data = interpolate(ref.state().path("ItemSelector"), join.path("input"), context);
                }
                JsonNode processor = ref.state().has("ItemProcessor") ? ref.state().path("ItemProcessor") : ref.state().path("Iterator");
                events.add(event("MapIterationStarted", "camel-k", ref.name(), parent).put("index", index));
                spawn(parent, ref.name(), index, requiredText(processor, "StartAt"), data);
            }
        }

        private void spawn(ObjectNode parent, String owner, int index, String startAt, JsonNode data) {
            long sequence = payload.path("threadSeq").asLong(1);
            payload.put("threadSeq", sequence + 1);
            String id = "t" + sequence;
            ObjectNode child = JSON.createObjectNode();
            child.put("id", id);
            child.put("parent", id(parent));
            child.put("owner", owner);
            child.put("index", index);
            child.put("path", (path(parent).isEmpty() ? "" : path(parent) + "/") + owner + "[" + index + "]");
            child.put("state", startAt);
            child.put("status", "RUNNING");
            child.put("step", 0);
            child.set("data", data);
            threads.set(id, child);
            schedule(child);
        }

        private void schedule(ObjectNode thread) {
            long step = thread.path("step").asLong() + 1;
            thread.put("step", step);
            thread.put("status", "RUNNING");
            advances.add(new Advance(id(thread), step));
        }

        private void finishState(ObjectNode thread, StateRef ref, String visitId, JsonNode input, JsonNode result, JsonNode taskInput) {
            String type = ref.state().path("Type").asText();
            JsonNode output = applyResultPath(input, result, ref.state().path("ResultPath"));
            ObjectNode record = record(thread, ref.name(), visitId, input, result, output, "SUCCEEDED");
            if (taskInput != null) {
                record.set("taskInput", taskInput);
                record.put("taskInputHash", sha256(taskInput));
            }
            thread.set("data", output);
            ObjectNode exited = event(type + "StateExited", "redis", ref.name(), thread);
            exited.put("inputHash", record.path("inputHash").asText());
            exited.put("outputHash", record.path("outputHash").asText());
            events.add(exited);
            if ("Succeed".equals(type) || ref.state().path("End").asBoolean(false)) {
                completeThread(thread, ref.name(), output, record.path("outputHash").asText());
            } else {
                thread.put("state", requiredText(ref.state(), "Next"));
                schedule(thread);
            }
        }

        private void completeThread(ObjectNode thread, String lastState, JsonNode output, String outputHash) {
            if (!thread.has("parent")) {
                thread.put("status", "SUCCEEDED");
                events.add(event("ExecutionSucceeded", "camel-k", lastState, thread).put("outputHash", outputHash));
                return;
            }
            ObjectNode parent = thread(thread.path("parent").asText());
            ObjectNode join = requiredObject(parent, "join");
            int index = thread.path("index").asInt();
            threads.remove(id(thread));
            ((ArrayNode) join.get("results")).set(index, output.deepCopy());
            join.put("done", join.path("done").asInt() + 1);
            if ("Map".equals(join.path("type").asText())) {
                events.add(event("MapIterationSucceeded", "camel-k", join.path("state").asText(), parent).put("index", index));
                startIterations(parent);
            }
            if (join.path("done").asInt() == join.path("total").asInt()) completeJoin(parent);
        }

        private void completeJoin(ObjectNode parent) {
            ObjectNode join = (ObjectNode) parent.remove("join");
            String name = join.path("state").asText();
            events.add(event(join.path("type").asText() + "StateSucceeded", "camel-k", name, parent));
            parent.put("status", "RUNNING");
            finishState(parent, state(name), join.path("visitId").asText(), join.path("input"), join.path("results"), null);
        }

        /** Fails a thread; a failed branch or iteration fails its Parallel or Map state, up to the execution. */
        private void failThread(ObjectNode thread, String stateName, String error, String cause) {
            thread.remove("pendingTask");
            if (!thread.has("parent")) {
                thread.put("status", "FAILED");
                if (error != null) execution.put("error", error);
                if (cause != null) execution.put("cause", cause);
                events.add(event("ExecutionFailed", "camel-k", stateName, thread)
                        .put("error", error == null ? "" : error).put("cause", cause == null ? "" : cause));
                return;
            }
            String errorText = error == null ? "" : error;
            String causeText = cause == null ? "" : cause;
            ObjectNode parent = thread(thread.path("parent").asText());
            threads.remove(id(thread));
            ObjectNode join = (ObjectNode) parent.remove("join");
            String type = join.path("type").asText();
            String name = join.path("state").asText();
            if ("Map".equals(type)) {
                events.add(event("MapIterationFailed", "camel-k", name, parent)
                        .put("index", thread.path("index").asInt()).put("error", errorText).put("cause", causeText));
                for (JsonNode sibling : threads) {
                    if (id(parent).equals(sibling.path("parent").asText())) {
                        events.add(event("MapIterationAborted", "camel-k", name, parent).put("index", sibling.path("index").asInt()));
                    }
                }
            }
            removeDescendants(id(parent));
            events.add(event(type + "StateFailed", "camel-k", name, parent).put("error", errorText).put("cause", causeText));
            record(parent, name, join.path("visitId").asText(), join.path("input"),
                    JSON.createObjectNode().put("Error", errorText).put("Cause", causeText), join.path("input"), "FAILED");
            failThread(parent, name, error, cause);
        }

        private void removeDescendants(String ancestor) {
            List<String> doomed = new ArrayList<>();
            threads.fields().forEachRemaining(entry -> {
                JsonNode cursor = entry.getValue();
                while (cursor.has("parent")) {
                    if (ancestor.equals(cursor.path("parent").asText())) {
                        doomed.add(entry.getKey());
                        break;
                    }
                    cursor = threads.path(cursor.path("parent").asText());
                }
            });
            doomed.forEach(threads::remove);
        }

        private ObjectNode record(ObjectNode thread, String name, String visitId, JsonNode input, JsonNode result,
                                  JsonNode output, String status) {
            ObjectNode record = historyRecord(name, visitId, input, result, output, status);
            if (!path(thread).isEmpty()) record.put("path", path(thread));
            history.add(record);
            steps.add(record);
            return record;
        }

        private ObjectNode startedStep(ObjectNode thread, String name, String visitId, JsonNode input) {
            ObjectNode step = JSON.createObjectNode();
            step.put("visitId", visitId);
            step.put("state", name);
            step.put("status", "RUNNING");
            step.set("input", input.deepCopy());
            step.put("inputHash", sha256(input));
            if (!path(thread).isEmpty()) step.put("path", path(thread));
            steps.add(step);
            return step;
        }

        Transition finish() {
            ObjectNode root = thread(ROOT);
            String status = root.path("status").asText();
            if (TERMINAL.contains(status)) {
                List<String> children = new ArrayList<>();
                threads.fieldNames().forEachRemaining(name -> { if (!ROOT.equals(name)) children.add(name); });
                children.forEach(threads::remove);
            }
            ArrayNode active = JSON.createArrayNode();
            for (JsonNode thread : threads) {
                if (TERMINAL.contains(thread.path("status").asText())) continue;
                ObjectNode entry = active.addObject();
                entry.put("state", thread.path("state").asText());
                entry.put("status", thread.path("status").asText());
                entry.put("thread", thread.path("id").asText());
                if (!thread.path("path").asText("").isEmpty()) entry.put("path", thread.path("path").asText());
            }
            execution.put("currentState", root.path("state").asText());
            execution.put("status", "WAITING_CHILDREN".equals(status) ? "RUNNING" : status);
            execution.put("revision", revision + 1);
            execution.set("activeStates", active);
            JsonNode data = root.remove("data");
            payload.set("data", data == null ? JSON.nullNode() : data);
            payload.remove("pendingTask");
            return new Transition(payload, task, events, advances, steps);
        }
    }

    private static String id(JsonNode thread) {
        return thread.path("id").asText();
    }

    private static String path(JsonNode thread) {
        return thread.path("path").asText("");
    }

    private ObjectNode event(String type, String source, String state, JsonNode thread) {
        ObjectNode event = JSON.createObjectNode();
        event.put("type", type);
        event.put("source", source);
        event.put("state", state);
        if (thread != null && !path(thread).isEmpty()) event.put("path", path(thread));
        return event;
    }

    private ObjectNode historyRecord(String name, String visitId, JsonNode input, JsonNode result, JsonNode output, String status) {
        ObjectNode record = JSON.createObjectNode();
        record.put("state", name);
        record.put("visitId", visitId);
        record.put("status", status);
        record.set("input", input == null ? JSON.nullNode() : input.deepCopy());
        record.set("result", result == null ? JSON.nullNode() : result.deepCopy());
        record.set("output", output == null ? JSON.nullNode() : output.deepCopy());
        record.put("inputHash", sha256(input));
        record.put("outputHash", sha256(output));
        return record;
    }
    private JsonNode applyResultPath(JsonNode input, JsonNode result, JsonNode resultPath) {
        if (resultPath != null && resultPath.isNull()) return input.deepCopy();
        if (resultPath == null || !resultPath.isTextual()) return result == null ? input.deepCopy() : result.deepCopy();
        String path = resultPath.asText();
        if ("$".equals(path)) return result == null ? JSON.nullNode() : result.deepCopy();
        if (!path.startsWith("$.") || path.length() < 3) throw new IllegalArgumentException("Unsupported ResultPath: " + path);
        ObjectNode root = input != null && input.isObject() ? (ObjectNode) input.deepCopy() : JSON.createObjectNode();
        String[] parts = path.substring(2).split("\\.");
        ObjectNode cursor = root;
        for (int i = 0; i < parts.length - 1; i++) {
            JsonNode child = cursor.get(parts[i]);
            if (child == null || child.isNull()) {
                ObjectNode created = JSON.createObjectNode();
                cursor.set(parts[i], created);
                cursor = created;
            } else if (child.isObject()) cursor = (ObjectNode) child;
            else throw new IllegalArgumentException("ResultPath parent is not an object: " + parts[i]);
        }
        cursor.set(parts[parts.length - 1], result == null ? JSON.nullNode() : result.deepCopy());
        return root;
    }

    private boolean matches(JsonNode data, JsonNode choice) {
        if (choice.has("And")) {
            for (JsonNode part : choice.path("And")) if (!matches(data, part)) return false;
            return true;
        }
        if (choice.has("Or")) {
            for (JsonNode part : choice.path("Or")) if (matches(data, part)) return true;
            return false;
        }
        if (choice.has("Not")) return !matches(data, choice.path("Not"));
        String variable = requiredText(choice, "Variable");
        JsonNode value = readPath(data, variable);
        if (choice.has("IsPresent")) return choice.path("IsPresent").asBoolean() == !value.isMissingNode();
        if (value.isMissingNode()) return false;
        if (choice.has("StringEquals")) return value.isTextual() && value.textValue().equals(choice.path("StringEquals").asText());
        if (choice.has("BooleanEquals")) return value.isBoolean() && value.booleanValue() == choice.path("BooleanEquals").asBoolean();
        if (choice.has("NumericEquals")) return value.isNumber() && value.decimalValue().compareTo(choice.path("NumericEquals").decimalValue()) == 0;
        if (choice.has("NumericGreaterThan")) return value.isNumber() && value.decimalValue().compareTo(choice.path("NumericGreaterThan").decimalValue()) > 0;
        if (choice.has("NumericGreaterThanEquals")) return value.isNumber() && value.decimalValue().compareTo(choice.path("NumericGreaterThanEquals").decimalValue()) >= 0;
        throw new IllegalArgumentException("Unsupported Choice operator.");
    }

    private void validateChoice(JsonNode choice, ObjectNode states) {
        if (!choice.isObject()) throw new IllegalArgumentException("Invalid Choice rule.");
        String target = requiredText(choice, "Next");
        requireTarget(target, states);
        validateCondition(choice);
    }

    private void validateCondition(JsonNode choice) {
        if (!choice.isObject()) throw new IllegalArgumentException("Invalid Choice rule.");
        if (choice.has("And") || choice.has("Or")) {
            String key = choice.has("And") ? "And": "Or";
            if (!choice.path(key).isArray() || choice.path(key).isEmpty()) throw new IllegalArgumentException(key + " must contain at least one rule.");
            for (JsonNode nested : choice.path(key)) validateCondition(nested);
            rejectUnknown((ObjectNode) choice, Set.of(key, "Next"), "Choice rule");
            return;
        }
        if (choice.has("Not")) {
            validateCondition(choice.path("Not"));
            rejectUnknown((ObjectNode) choice, Set.of("Not", "Next"), "Choice rule");
            return;
        }
        String variable = requiredText(choice, "Variable");
        if (!variable.equals("$") && !variable.startsWith("$.")) throw new IllegalArgumentException("Unsupported Choice JSONPath: " + variable);
        Set<String> operators = Set.of("IsPresent", "StringEquals", "BooleanEquals", "NumericEquals", "NumericGreaterThan", "NumericGreaterThanEquals");
        long count = operators.stream().filter(choice::has).count();
        if (count != 1) throw new IllegalArgumentException("A Choice rule must have exactly one operator.");
        Set<String> allowed = new java.util.HashSet<>(operators);
        allowed.add("Variable");
        allowed.add("Next");
        rejectUnknown((ObjectNode) choice, allowed, "Choice rule");
    }

    private void requireTarget(String target, ObjectNode states) {
        if (!states.has(target)) throw new IllegalArgumentException("Transition to unknown state: " + target);
    }

    private void rejectUnknown(ObjectNode node, Set<String> allowed, String scope) {
        Iterator<String> names = node.fieldNames();
        while (names.hasNext()) {
            String name = names.next();
            if (!allowed.contains(name)) throw new IllegalArgumentException("Unsupported ASL field in " + scope + ": " + name);
        }
    }

    private void validateResultPath(JsonNode path) {
        if (path.isNull()) return;
        if (!path.isTextual() || (!"$".equals(path.asText()) && !path.asText().matches("\\$\\.[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*"))) {
            throw new IllegalArgumentException("Unsupported ResultPath: " + path.asText());
        }
    }

    /** Resolves {@code key.$} fields; {@code context} holds the {@code $$} context object (Map ItemSelector only). */
    private JsonNode interpolate(JsonNode template, JsonNode input, JsonNode context) {
        if (template.isObject()) {
            ObjectNode result = JSON.createObjectNode();
            Iterator<Map.Entry<String, JsonNode>> fields = template.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> field = fields.next();
                String key = field.getKey();
                if (key.endsWith(".$")) {
                    String path = field.getValue().asText();
                    JsonNode value;
                    if (path.startsWith("$$.")) {
                        if (context == null) throw new IllegalArgumentException("Unsupported JSONPath: " + path);
                        value = readPath(context, path.substring(1));
                    } else value = readPath(input, path);
                    result.set(key.substring(0, key.length() - 2), value.deepCopy());
                } else result.set(key, interpolate(field.getValue(), input, context));
            }
            return result;
        }
        if (template.isArray()) {
            ArrayNode result = JSON.createArrayNode();
            for (JsonNode item : template) result.add(interpolate(item, input, context));
            return result;
        }
        return template.deepCopy();
    }

    private JsonNode readPath(JsonNode input, String path) {
        if ("$".equals(path)) return input == null ? JSON.missingNode() : input;
        if (!path.startsWith("$.") || path.length() < 3) throw new IllegalArgumentException("Unsupported JSONPath: " + path);
        JsonNode current = input;
        for (String part : path.substring(2).split("\\.")) {
            if (current == null || !current.isObject()) return JSON.missingNode();
            current = current.path(part);
            if (current.isMissingNode()) return current;
        }
        return current;
    }

    private String sha256(JsonNode value) {
        try {
            byte[] canonical = JSON.writeValueAsBytes(canonicalize(value == null ? JSON.nullNode() : value));
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(canonical));
        } catch (JsonProcessingException | NoSuchAlgorithmException error) {
            throw new IllegalStateException("Could not compute the payload hash.", error);
        }
    }

    private ObjectNode requiredObject(JsonNode value, String field) {
        JsonNode node = value.path(field);
        if (!node.isObject()) throw new IllegalArgumentException("Expected a JSON object: " + field);
        return (ObjectNode) node;
    }

    private ObjectNode requiredObject(ObjectNode value, String field) {
        return requiredObject((JsonNode) value, field);
    }

    private String requiredText(JsonNode value, String field) {
        JsonNode node = value.path(field);
        if (!node.isTextual() || node.asText().isBlank()) throw new IllegalArgumentException("Expected non-empty text: " + field);
        return node.asText();
    }

    private ArrayNode ensureArray(ObjectNode value, String field) {
        JsonNode node = value.get(field);
        if (node == null) {
            ArrayNode array = JSON.createArrayNode();
            value.set(field, array);
            return array;
        }
        if (!node.isArray()) throw new IllegalArgumentException("Expected a JSON array:" + field);
        return (ArrayNode) node;
    }

    private ArrayNode requiredArray(ObjectNode value, String field) {
        JsonNode node = value.path(field);
        if (!node.isArray()) throw new IllegalArgumentException("Expected a JSON array:" + field);
        return (ArrayNode) node;
    }

    private JsonNode canonicalize(JsonNode value) {
        if (value.isObject()) {
            ObjectNode sorted = JSON.createObjectNode();
            TreeMap<String, JsonNode> fields = new TreeMap<>();
            value.fields().forEachRemaining(entry -> fields.put(entry.getKey(), entry.getValue()));
            fields.forEach((key, child) -> sorted.set(key, canonicalize(child)));
            return sorted;
        }
        if (value.isArray()) {
            ArrayNode sorted = JSON.createArrayNode();
            value.forEach(child -> sorted.add(canonicalize(child)));
            return sorted;
        }
        return value.deepCopy();
    }
}
