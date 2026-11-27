package dev.camelkstatemachine;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.*;

class AslRouterTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final AslRouter router = new AslRouter();

    @Test
    void routesChoiceAndPreservesHistoryAndHashesAcrossSteps() throws Exception {
        ObjectNode payload = JSON.readValue("""
                {
                  "definition": {"StartAt":"Check","States":{
                    "Check":{"Type":"Choice","Choices":[{"Variable":"$.orderId","IsPresent":true,"Next":"Save"}],"Default":"Invalid"},
                    "Save":{"Type":"Pass","Result":{"saved":true},"ResultPath":"$.persistence","Next":"Done"},
                    "Done":{"Type":"Succeed"},
                    "Invalid":{"Type":"Fail","Error":"Invalid"}
                  }},
                  "execution":{"id":"exec-1","currentState":"Check","revision":0,"status":"RUNNING"},
                  "data":{"orderId":"ORD-1"}
                }
                """, ObjectNode.class);

        payload = router.advance(payload).payload();
        assertEquals("Save", payload.path("execution").path("currentState").asText());
        assertEquals(1, payload.path("history").size());
        assertEquals("Check", payload.path("history").get(0).path("state").asText());
        assertEquals(payload.path("history").get(0).path("inputHash").asText(),
                payload.path("history").get(0).path("outputHash").asText());

        payload = router.advance(payload).payload();
        assertEquals("Done", payload.path("execution").path("currentState").asText());
        assertTrue(payload.path("data").path("persistence").path("saved").asBoolean());
        assertNotEquals(payload.path("history").get(0).path("outputHash").asText(),
                payload.path("history").get(1).path("outputHash").asText());

        payload = router.advance(payload).payload();
        assertEquals("SUCCEEDED", payload.path("execution").path("status").asText());
        assertEquals(3, payload.path("history").size());
    }

    @Test
    void buildsKnativeTaskInputAndWaitsForResultBeforeTransitioning() throws Exception {
        ObjectNode payload = JSON.readValue("""
                {
                  "definition":{"StartAt":"Reserve","States":{
                    "Reserve":{"Type":"Task","Resource":"orders:reserve-stock",
                      "Parameters":{"Payload":{"orderId.$":"$.orderId"}},
                      "ResultPath":"$.reservation","Next":"Done"},
                    "Done":{"Type":"Succeed"}
                  }},
                  "execution":{"id":"exec-2","currentState":"Reserve","revision":0,"status":"RUNNING"},
                  "data":{"orderId":"ORD-2"}
                }
                """, ObjectNode.class);

        var transition = router.advance(payload);
        assertEquals("WAITING_TASK", transition.payload().path("execution").path("status").asText());
        assertEquals("orders:reserve-stock", transition.taskRequest().resource());
        assertEquals("ORD-2", transition.taskRequest().input().path("orderId").asText());
        assertFalse(transition.taskRequest().input().has("operation"));
        assertEquals("exec-2:0:Reserve", transition.taskRequest().idempotencyKey());

        payload = router.completeTask(transition.payload(), JSON.readTree("{\"reference\":\"VOL-2\"}"), null, null).payload();
        assertEquals("Done", payload.path("execution").path("currentState").asText());
        assertEquals("VOL-2", payload.path("data").path("reservation").path("reference").asText());
    }

    @Test
    void emitsStepFunctionsStyleHistoryEventsForEachTransition() throws Exception {
        ObjectNode payload = JSON.readValue("""
                {
                  "definition":{"StartAt":"Check","States":{
                    "Check":{"Type":"Choice","Choices":[{"Variable":"$.ok","BooleanEquals":true,"Next":"Reserve"}],"Default":"Rejected"},
                    "Reserve":{"Type":"Task","Resource":"orders:reserve-stock","Parameters":{"Payload":{}},"End":true},
                    "Rejected":{"Type":"Fail","Error":"Rejected","Cause":"Not ok"}
                  }},
                  "execution":{"id":"exec-e","currentState":"Check","revision":0,"status":"RUNNING"},
                  "data":{"ok":true}
                }
                """, ObjectNode.class);

        var choice = router.advance(payload);
        assertEquals(List.of("ChoiceStateEntered", "ChoiceStateExited"), types(choice));
        assertEquals("Reserve", choice.events().get(1).path("next").asText());

        var task = router.advance(choice.payload());
        assertEquals(List.of("TaskStateEntered"), types(task));
        assertEquals("orders:reserve-stock", task.events().get(0).path("resource").asText());

        var done = router.completeTask(task.payload(), JSON.readTree("{}"), null, null);
        assertEquals(List.of("TaskStateExited", "ExecutionSucceeded"), types(done));
        assertEquals("redis", done.events().get(0).path("source").asText());
        assertEquals(done.payload().path("history").get(1).path("outputHash").asText(),
                done.events().get(0).path("outputHash").asText());

        var failedTask = router.completeTask(task.payload(), null, "Stock.Unavailable", "No stock");
        assertEquals(List.of("ExecutionFailed"), types(failedTask));
        assertEquals("Stock.Unavailable", failedTask.events().get(0).path("error").asText());

        ((ObjectNode) payload.get("data")).put("ok", false);
        var fail = router.advance(router.advance(payload).payload());
        assertEquals(List.of("FailStateEntered", "ExecutionFailed"), types(fail));
        assertEquals("Not ok", fail.events().get(1).path("cause").asText());
    }

    private static List<String> types(AslRouter.Transition transition) {
        return transition.events().stream().map(event -> event.path("type").asText()).toList();
    }

    @Test
    void rejectsUnsupportedStateTypesInsteadOfSilentlyContinuing() throws Exception {
        ObjectNode payload = JSON.readValue("""
                {"definition":{"States":{"Pause":{"Type":"Wait","Seconds":1,"End":true}}},
                 "execution":{"id":"exec-3","currentState":"Pause","revision":0,"status":"RUNNING"},
                 "data":{}}
                """, ObjectNode.class);
        assertEquals("Unsupported ASL state type: Wait", assertThrows(IllegalArgumentException.class,
                () -> router.advance(payload)).getMessage());
    }

    @Test
    void rejectsUnsupportedTaskParametersAndResultPathsDuringValidation() throws Exception {
        ObjectNode taskDefinition = JSON.readValue("""
                {"StartAt":"Call","States":{
                  "Call":{"Type":"Task","Resource":"orders:register",
                    "Parameters":{"Payload":{},"TimeoutSeconds":5},"End":true}
                }}
                """, ObjectNode.class);
        assertTrue(assertThrows(IllegalArgumentException.class, () -> router.validate(taskDefinition))
                .getMessage().contains("TimeoutSeconds"));

        ObjectNode unknownResource = JSON.readValue("""
                {"StartAt":"Call","States":{
                  "Call":{"Type":"Task","Resource":"orders:unknown","Parameters":{"Payload":{}},"End":true}
                }}
                """, ObjectNode.class);
        assertTrue(assertThrows(IllegalArgumentException.class, () -> router.validate(unknownResource))
                .getMessage().contains("Unsupported Task resource"));

        ObjectNode passDefinition = JSON.readValue("""
                {"StartAt":"Copy","States":{
                  "Copy":{"Type":"Pass","Result":{},"ResultPath":"$.items[0]","End":true}
                }}
                """, ObjectNode.class);
        assertTrue(assertThrows(IllegalArgumentException.class, () -> router.validate(passDefinition))
                .getMessage().contains("ResultPath"));
    }

    @Test
    void executesComplexOrderExampleAndRunsPaymentFailureCompensation() throws Exception {
        ObjectNode definition;
        try (InputStream source = getClass().getClassLoader().getResourceAsStream("commandes.asl.json")) {
            assertNotNull(source);
            definition = JSON.readValue(source, ObjectNode.class);
        }
        router.validate(definition);

        ObjectNode success = runExample(definition, true);
        assertEquals("SUCCEEDED", success.path("execution").path("status").asText());
        assertEquals(List.of(
                "ValiderCommande", "EnregistrerCommande", "EvaluerRisque", "DeciderRisque",
                "ReserverStock", "VerifierStock", "AutoriserPaiement", "VerifierPaiement",
                "CreerExpedition", "VerifierExpedition", "NotifierClient", "PublierConfirmation"),
                stateHistory(success));

        ObjectNode declined = runExample(definition, false);
        assertEquals("FAILED", declined.path("execution").path("status").asText());
        assertEquals("Commande.PaiementRefuse", declined.path("execution").path("error").asText());
        assertTrue(stateHistory(declined).contains("LibererStockApresRefus"));
    }

    private ObjectNode runExample(ObjectNode definition, boolean paymentApproved) throws Exception {
        ObjectNode payload = JSON.createObjectNode();
        payload.set("definition", definition.deepCopy());
        ObjectNode execution = JSON.createObjectNode();
        execution.put("id", paymentApproved ? "order-success" : "order-declined");
        execution.put("currentState", definition.path("StartAt").asText());
        execution.put("revision", 0);
        execution.put("status", "RUNNING");
        payload.set("execution", execution);
        payload.set("data", JSON.readTree("""
                {"commandeId":"ORD-42","client":{"courriel":"client@example.test"},
                 "montant":149.95,"riskLevel":"FAIBLE","stockDisponible":true,
                 "paiementApprouve":%s,"expeditionDisponible":true}
                """.formatted(paymentApproved)));
        payload.set("history", JSON.createArrayNode());

        while ("RUNNING".equals(payload.path("execution").path("status").asText())
                || "WAITING_TASK".equals(payload.path("execution").path("status").asText())) {
            AslRouter.Transition transition = router.advance(payload);
            payload = transition.payload();
            if (transition.taskRequest() != null) {
                JsonNode result = switch (transition.taskRequest().state()) {
                    case "EnregistrerCommande" -> JSON.readTree("{\"saved\":true,\"reference\":\"CMD-ORD-42\"}");
                    case "EvaluerRisque" -> JSON.readTree("{\"riskLevel\":\"FAIBLE\"}");
                    case "ReserverStock" -> JSON.readTree("{\"reserved\":true,\"reservationId\":\"RES-ORD-42\"}");
                    case "AutoriserPaiement" -> JSON.readTree("{\"approved\":" + paymentApproved + "}");
                    case "LibererStockApresRefus", "LibererStockApresEchecExpedition" -> JSON.readTree("{\"released\":true}");
                    case "CreerExpedition" -> JSON.readTree("{\"created\":true,\"suivi\":\"EXP-ORD-42\"}");
                    case "NotifierClient" -> JSON.readTree("{\"notified\":true}");
                    case "PublierConfirmation" -> JSON.readTree("{\"confirmed\":true}");
                    default -> throw new AssertionError("Task inattendue : " + transition.taskRequest().state());
                };
                payload = router.completeTask(payload, result, null, null).payload();
            }
        }
        return payload;
    }

    private List<String> stateHistory(ObjectNode payload) {
        List<String> states = new ArrayList<>();
        payload.path("history").forEach(step -> states.add(step.path("state").asText()));
        return states;
    }

    @Test
    void hashesJsonObjectsIndependentlyOfInsertionOrder() throws Exception {
        ObjectNode first = JSON.readValue("""
                {"definition":{"States":{"P":{"Type":"Pass","Next":"Done"},"Done":{"Type":"Succeed"}}},
                 "execution":{"id":"exec-a","currentState":"P","revision":0,"status":"RUNNING"},
                 "data":{"a":1,"b":{"c":2,"d":3}}}
                """, ObjectNode.class);
        ObjectNode second = JSON.readValue("""
                {"definition":{"States":{"P":{"Type":"Pass","Next":"Done"},"Done":{"Type":"Succeed"}}},
                 "execution":{"id":"exec-b","currentState":"P","revision":0,"status":"RUNNING"},
                 "data":{"b":{"d":3,"c":2},"a":1}}
                """, ObjectNode.class);

        assertEquals(router.advance(first).payload().path("history").get(0).path("inputHash").asText(),
                router.advance(second).payload().path("history").get(0).path("inputHash").asText());
    }

    /** A Task outcome returned by the fake action services in {@link #drive}. */
    private record Reply(JsonNode result, String error) {
        static Reply ok(String json) throws Exception { return new Reply(JSON.readTree(json), null); }
        static Reply fail(String error) { return new Reply(null, error); }
    }

    private record Run(ObjectNode payload, List<String> events, int maxThreads) {}

    /**
     * Plays the orchestrator: runs advance messages in FIFO order, and answers pending Tasks only once no
     * advance is left, newest first, so branches and iterations finish out of order.
     */
    private Run drive(String definition, String data, Function<AslRouter.TaskRequest, Reply> services) throws Exception {
        ObjectNode payload = JSON.createObjectNode();
        payload.set("definition", JSON.readTree(definition));
        router.validate((ObjectNode) payload.get("definition"));
        payload.set("execution", JSON.readTree("{\"id\":\"exec-p\",\"currentState\":\""
                + payload.path("definition").path("StartAt").asText() + "\",\"revision\":0,\"status\":\"RUNNING\"}"));
        payload.set("data", JSON.readTree(data));
        Deque<AslRouter.Advance> advances = new ArrayDeque<>(List.of(new AslRouter.Advance("t0", 0)));
        Deque<AslRouter.TaskRequest> tasks = new ArrayDeque<>();
        List<String> events = new ArrayList<>();
        int maxThreads = 1;
        while (!advances.isEmpty() || !tasks.isEmpty()) {
            AslRouter.Transition transition;
            if (!advances.isEmpty()) {
                AslRouter.Advance advance = advances.removeFirst();
                if (!router.isRunnable(payload, advance.threadId(), advance.step())) continue;
                transition = router.advance(payload, advance.threadId());
            } else {
                AslRouter.TaskRequest task = tasks.removeLast();
                if (router.pendingTask(payload, task.idempotencyKey()) == null) continue;
                Reply reply = services.apply(task);
                transition = router.completeTask(payload, task.idempotencyKey(), reply.result(), reply.error(),
                        reply.error() == null ? null : "Failed at " + task.path());
            }
            payload = transition.payload();
            advances.addAll(transition.advances());
            if (transition.taskRequest() != null) tasks.addLast(transition.taskRequest());
            transition.events().forEach(event -> events.add(event.path("type").asText()
                    + (event.has("index") ? "#" + event.path("index").asInt() : "")
                    + (event.has("path") ? "@" + event.path("path").asText() : "")));
            maxThreads = Math.max(maxThreads, payload.path("threads").size());
        }
        return new Run(payload, events, maxThreads);
    }

    private static final String PARALLEL = """
            {"StartAt":"Fulfil","States":{
              "Fulfil":{"Type":"Parallel","ResultPath":"$.fulfilment","Next":"Done","Branches":[
                {"StartAt":"Reserve","States":{
                  "Reserve":{"Type":"Task","Resource":"orders:reserve-stock",
                    "Parameters":{"Payload":{"commandeId.$":"$.orderId"}},"End":true}}},
                {"StartAt":"Label","States":{
                  "Label":{"Type":"Pass","Result":{"label":"L-1"},"Next":"Notify"},
                  "Notify":{"Type":"Task","Resource":"orders:notify-customer",
                    "Parameters":{"Payload":{"label.$":"$.label"}},"End":true}}}
              ]},
              "Done":{"Type":"Succeed"}
            }}
            """;

    @Test
    void runsParallelBranchesAndKeepsBranchOrderInTheOutput() throws Exception {
        Run run = drive(PARALLEL, "{\"orderId\":\"ORD-7\"}", task -> {
            assertEquals(task.state().equals("Reserve") ? "Fulfil[0]" : "Fulfil[1]", task.path());
            return task.state().equals("Reserve") ? new Reply(JSON.createObjectNode().put("reserved", true), null)
                    : new Reply(JSON.createObjectNode().put("notified", task.input().path("label").asText()), null);
        });
        ObjectNode payload = run.payload();
        assertEquals("SUCCEEDED", payload.path("execution").path("status").asText());
        assertTrue(payload.path("data").path("fulfilment").get(0).path("reserved").asBoolean());
        assertEquals("L-1", payload.path("data").path("fulfilment").get(1).path("notified").asText());
        assertEquals("ORD-7", payload.path("data").path("orderId").asText());
        assertEquals(3, run.maxThreads());
        assertEquals(1, payload.path("threads").size());
        assertEquals(0, payload.path("execution").path("activeStates").size());
        assertEquals(List.of("ParallelStateEntered", "ParallelStateStarted",
                "TaskStateEntered@Fulfil[0]", "PassStateEntered@Fulfil[1]", "PassStateExited@Fulfil[1]",
                "TaskStateEntered@Fulfil[1]", "TaskStateExited@Fulfil[1]", "TaskStateExited@Fulfil[0]",
                "ParallelStateSucceeded", "ParallelStateExited", "SucceedStateEntered", "SucceedStateExited",
                "ExecutionSucceeded"), run.events());
        List<String> visits = new ArrayList<>();
        payload.path("history").forEach(step -> visits.add(step.path("state").asText() + ":" + step.path("path").asText("")));
        assertEquals(List.of("Label:Fulfil[1]", "Notify:Fulfil[1]", "Reserve:Fulfil[0]", "Fulfil:", "Done:"), visits);
    }

    @Test
    void failedBranchFailsTheParallelStateAndIgnoresLateResults() throws Exception {
        Run run = drive(PARALLEL, "{\"orderId\":\"ORD-8\"}",
                task -> task.state().equals("Notify") ? Reply.fail("Notify.Down")
                        : new Reply(JSON.createObjectNode().put("reserved", true), null));
        ObjectNode payload = run.payload();
        assertEquals("FAILED", payload.path("execution").path("status").asText());
        assertEquals("Notify.Down", payload.path("execution").path("error").asText());
        assertEquals("Failed at Fulfil[1]", payload.path("execution").path("cause").asText());
        assertTrue(run.events().containsAll(List.of("ParallelStateFailed", "ExecutionFailed")));
        assertFalse(run.events().contains("TaskStateExited@Fulfil[0]"), "the reserve result arrives after the failure");
        assertEquals(1, payload.path("threads").size());
        JsonNode last = payload.path("history").get(payload.path("history").size() - 1);
        assertEquals("Fulfil", last.path("state").asText());
        assertEquals("FAILED", last.path("status").asText());
    }

    private static final String MAP = """
            {"StartAt":"Items","States":{
              "Items":{"Type":"Map","ItemsPath":"$.items","MaxConcurrency":%d,"ResultPath":"$.reservations",
                "ItemSelector":{"orderId.$":"$.orderId","sku.$":"$$.Map.Item.Value.sku","position.$":"$$.Map.Item.Index"},
                "ItemProcessor":{"ProcessorConfig":{"Mode":"INLINE"},"StartAt":"ReserveItem","States":{
                  "ReserveItem":{"Type":"Task","Resource":"orders:reserve-stock",
                    "Parameters":{"Payload":{"commandeId.$":"$.orderId","sku.$":"$.sku","position.$":"$.position"}},
                    "ResultPath":"$.reservation","End":true}}},
                "End":true}
            }}
            """;

    @Test
    void mapRunsEachItemWithItemSelectorAndRespectsMaxConcurrency() throws Exception {
        Function<AslRouter.TaskRequest, Reply> reserve = task -> {
            if ("B".equals(task.input().path("sku").asText())) {
                assertEquals("Items[1]", task.path());
                assertEquals(1, task.input().path("position").asInt());
            }
            return new Reply(JSON.createObjectNode().put("reservationId", "RES-" + task.input().path("sku").asText()), null);
        };
        String data = "{\"orderId\":\"ORD-9\",\"items\":[{\"sku\":\"A\"},{\"sku\":\"B\"},{\"sku\":\"C\"}]}";
        for (int max : new int[] {1, 2, 0}) {
            Run run = drive(MAP.formatted(max), data, reserve);
            ObjectNode payload = run.payload();
            assertEquals("SUCCEEDED", payload.path("execution").path("status").asText(), "MaxConcurrency " + max);
            assertEquals(1 + (max == 0 ? 3 : max), run.maxThreads(), "MaxConcurrency " + max);
            JsonNode reservations = payload.path("data").path("reservations");
            assertEquals(3, reservations.size());
            for (int i = 0; i < 3; i++) {
                String sku = List.of("A", "B", "C").get(i);
                assertEquals(sku, reservations.get(i).path("sku").asText());
                assertEquals(i, reservations.get(i).path("position").asInt());
                assertEquals("ORD-9", reservations.get(i).path("orderId").asText());
                assertEquals("RES-" + sku, reservations.get(i).path("reservation").path("reservationId").asText());
            }
            assertTrue(run.events().containsAll(List.of("MapStateStarted", "MapIterationStarted#2", "MapIterationSucceeded#0",
                    "TaskStateEntered@Items[1]", "MapStateSucceeded", "MapStateExited", "ExecutionSucceeded")));
        }

        Run empty = drive(MAP.formatted(1), "{\"orderId\":\"ORD-0\",\"items\":[]}", reserve);
        assertEquals("SUCCEEDED", empty.payload().path("execution").path("status").asText());
        assertEquals(0, empty.payload().path("data").path("reservations").size());
        assertEquals(List.of("MapStateEntered", "MapStateStarted", "MapStateSucceeded", "MapStateExited", "ExecutionSucceeded"),
                empty.events());

        Run notArray = drive(MAP.formatted(1), "{\"orderId\":\"ORD-0\",\"items\":\"A\"}", reserve);
        assertEquals("States.Runtime", notArray.payload().path("execution").path("error").asText());
        assertEquals(List.of("MapStateEntered", "MapStateFailed", "ExecutionFailed"), notArray.events());
    }

    @Test
    void failedIterationAbortsRunningIterationsAndFailsTheMap() throws Exception {
        Run run = drive(MAP.formatted(0), "{\"orderId\":\"ORD-9\",\"items\":[{\"sku\":\"A\"},{\"sku\":\"B\"},{\"sku\":\"C\"}]}",
                task -> "C".equals(task.input().path("sku").asText()) ? Reply.fail("Stock.Unavailable")
                        : new Reply(JSON.createObjectNode(), null));
        assertEquals("FAILED", run.payload().path("execution").path("status").asText());
        assertEquals("Stock.Unavailable", run.payload().path("execution").path("error").asText());
        int failed = run.events().indexOf("MapIterationFailed#2");
        assertEquals(List.of("MapIterationFailed#2", "MapIterationAborted#0", "MapIterationAborted#1", "MapStateFailed", "ExecutionFailed"),
                run.events().subList(failed, run.events().size()));
    }

    @Test
    void runsAMapNestedInAParallelBranch() throws Exception {
        String definition = """
                {"StartAt":"Fulfil","States":{"Fulfil":{"Type":"Parallel","End":true,"Branches":[
                  {"StartAt":"Lines","States":{"Lines":{"Type":"Map","ItemsPath":"$.items","End":true,
                    "Iterator":{"StartAt":"Line","States":{"Line":{"Type":"Pass","End":true}}}}}},
                  {"StartAt":"Skip","States":{"Skip":{"Type":"Pass","Result":"ok","End":true}}}]}}}
                """;
        Run run = drive(definition, "{\"items\":[1,2]}", task -> { throw new AssertionError(); });
        assertEquals("SUCCEEDED", run.payload().path("execution").path("status").asText());
        assertEquals("[[1,2],\"ok\"]", run.payload().path("data").toString());
        assertTrue(run.events().contains("PassStateEntered@Fulfil[0]/Lines[1]"));
        assertTrue(run.events().contains("MapIterationStarted#1@Fulfil[0]"));
    }

    @Test
    void rejectsUnsupportedParallelAndMapDefinitions() throws Exception {
        String inline = "{\"StartAt\":\"I\",\"States\":{\"I\":{\"Type\":\"Pass\",\"End\":true}}}";
        List<List<String>> cases = List.of(
                List.of("{\"StartAt\":\"M\",\"States\":{\"M\":{\"Type\":\"Map\",\"End\":true,\"ItemProcessor\":"
                        + "{\"ProcessorConfig\":{\"Mode\":\"DISTRIBUTED\"},\"StartAt\":\"I\",\"States\":{\"I\":{\"Type\":\"Pass\",\"End\":true}}}}}}",
                        "Mode: DISTRIBUTED"),
                List.of("{\"StartAt\":\"M\",\"States\":{\"M\":{\"Type\":\"Map\",\"End\":true,\"Parameters\":{},\"Iterator\":" + inline + "}}}",
                        "Parameters"),
                List.of("{\"StartAt\":\"M\",\"States\":{\"M\":{\"Type\":\"Map\",\"End\":true}}}", "exactly one of ItemProcessor"),
                List.of("{\"StartAt\":\"P\",\"States\":{\"P\":{\"Type\":\"Parallel\",\"End\":true,\"Retry\":[],\"Branches\":[" + inline + "]}}}",
                        "Retry"),
                List.of("{\"StartAt\":\"P\",\"States\":{\"P\":{\"Type\":\"Parallel\",\"Next\":\"I\",\"Branches\":[" + inline + "]},"
                        + "\"I\":{\"Type\":\"Succeed\"}}}", "unique"),
                List.of("{\"StartAt\":\"P\",\"States\":{\"P\":{\"Type\":\"Parallel\",\"Next\":\"Done\",\"Branches\":["
                        + "{\"StartAt\":\"B\",\"States\":{\"B\":{\"Type\":\"Pass\",\"Next\":\"Done\"}}}]},\"Done\":{\"Type\":\"Succeed\"}}}",
                        "unknown state: Done"),
                List.of("{\"StartAt\":\"M\",\"States\":{\"M\":{\"Type\":\"Map\",\"End\":true,\"ItemSelector\":{\"v.$\":\"$$.Execution.Id\"},"
                        + "\"Iterator\":" + inline + "}}}", "$$.Execution.Id"));
        for (List<String> invalid : cases) {
            ObjectNode definition = (ObjectNode) JSON.readTree(invalid.get(0));
            String message = assertThrows(IllegalArgumentException.class, () -> router.validate(definition)).getMessage();
            assertTrue(message.contains(invalid.get(1)), message);
        }
    }

    @Test
    void runsTheStudioExampleWithItsMapAndParallelStates() throws Exception {
        String definition;
        try (InputStream source = getClass().getClassLoader().getResourceAsStream("orders.asl.json")) {
            assertNotNull(source);
            definition = new String(source.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        }
        Function<AslRouter.TaskRequest, Reply> services = task -> {
            JsonNode in = task.input();
            String order = in.path("commandeId").asText();
            ObjectNode result = JSON.createObjectNode();
            switch (task.resource()) {
                case "orders:register" -> result.put("reference", "CMD-" + order);
                case "orders:assess-risk" -> result.put("riskLevel", in.path("riskLevel").asText());
                case "orders:reserve-stock" -> result.put("reserved", in.path("stockDisponible").asBoolean());
                case "orders:authorize-payment" -> result.put("approved", in.path("approved").asBoolean());
                case "orders:create-shipment" -> result.put("created", in.path("available").asBoolean());
                case "orders:notify-customer" -> result.put("notified", in.path("courriel").asText().contains("@"));
                case "orders:publish-confirmation" -> result.put("confirmed", in.path("reference").asText().equals("CMD-" + order));
                default -> throw new AssertionError(task.resource());
            }
            return new Reply(result, null);
        };
        String input = """
                {"orderId":"ORD-1001","customer":{"email":"camille@example.test"},"amount":149.95,"riskCode":"FAIBLE",
                 "stockAvailable":%s,"paymentApproved":true,"shippingAvailable":true,
                 "items":[{"sku":"KB-101","quantity":1},{"sku":"MS-220","quantity":2},{"sku":"HD-330","quantity":1}]}
                """;

        Run success = drive(definition, input.formatted(true), services);
        JsonNode data = success.payload().path("data");
        assertEquals("SUCCEEDED", success.payload().path("execution").path("status").asText());
        assertEquals(3, success.maxThreads(), "MaxConcurrency 2 plus the root thread");
        assertEquals("MS-220", data.path("stock").get(1).path("sku").asText());
        assertTrue(data.path("stock").get(2).path("reservation").path("reserved").asBoolean());
        assertEquals("[{\"notified\":true},{\"confirmed\":true}]", data.path("finalization").toString());
        assertTrue(success.events().contains("TaskStateEntered@Finalize[1]"));

        Run outOfStock = drive(definition, input.formatted(false), services);
        assertEquals("FAILED", outOfStock.payload().path("execution").path("status").asText());
        assertEquals("Order.OutOfStock", outOfStock.payload().path("execution").path("error").asText());
        assertTrue(outOfStock.events().containsAll(List.of("FailStateEntered@ReserveItems[1]", "MapStateFailed", "ExecutionFailed")),
                outOfStock.events().toString());
        assertFalse(outOfStock.events().contains("TaskStateEntered@ReserveItems[2]"), "no new iteration after a failure");
    }
}
