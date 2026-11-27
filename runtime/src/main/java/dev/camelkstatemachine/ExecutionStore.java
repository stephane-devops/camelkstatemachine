package dev.camelkstatemachine;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import redis.clients.jedis.JedisPooled;
import redis.clients.jedis.params.ScanParams;
import redis.clients.jedis.resps.ScanResult;

import java.util.ArrayList;
import java.util.List;

public final class ExecutionStore implements AutoCloseable {
    /*
     * KEYS: execution, outbox, events, then one key per state visit record.
     * ARGV: expected revision, payload, revision, status, outbox count, outbox items,
     * 10 fields per visit record, then the events.
     */
    private static final String COMMIT_SCRIPT = """
            local current = redis.call('HGET', KEYS[1], 'revision')
            if not current or tonumber(current) ~= tonumber(ARGV[1]) then return 0 end
            redis.call('HSET', KEYS[1], 'payload', ARGV[2], 'revision', ARGV[3], 'status', ARGV[4])
            local i = 6
            for _ = 1, tonumber(ARGV[5]) do
              redis.call('LPUSH', KEYS[2], ARGV[i])
              i = i + 1
            end
            for k = 4, #KEYS do
              redis.call('HSET', KEYS[k],
                'visitId', ARGV[i],
                'state', ARGV[i + 1],
                'status', ARGV[i + 2],
                'inputJson', ARGV[i + 3],
                'inputHash', ARGV[i + 4],
                'taskInputJson', ARGV[i + 5],
                'taskInputHash', ARGV[i + 6],
                'resultJson', ARGV[i + 7],
                'outputJson', ARGV[i + 8],
                'outputHash', ARGV[i + 9])
              i = i + 10
            end
            for j = i, #ARGV do redis.call('RPUSH', KEYS[3], ARGV[j]) end
            redis.call('LTRIM', KEYS[3], -1000, -1)
            return 1
            """;
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JedisPooled redis;

    public ExecutionStore(String host, int port, String password) {
        this.redis = password == null || password.isBlank()
                ? new JedisPooled(host, port)
                : new JedisPooled(host, port, "default", password);
    }

    public void start(ObjectNode payload, ObjectNode message, ObjectNode startedEvent) {
        String id = payload.path("execution").path("id").asText();
        String key = key(id);
        String encoded = encode(payload);
        String outbox = encode(message);
        Object result = redis.eval("""
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('HSET', KEYS[1], 'payload', ARGV[1], 'revision', '0', 'status', 'RUNNING')
                redis.call('LPUSH', KEYS[2], ARGV[2])
                redis.call('RPUSH', KEYS[3], ARGV[3])
                return 1
                """, List.of(key, "asl:outbox", eventsKey(id)), List.of(encoded, outbox, encode(startedEvent)));
        if (!Long.valueOf(1).equals(result)) throw new IllegalStateException("Execution ID already in use.");
        redis.zadd(indexKey(), startedEvent.path("timestamp").asDouble(System.currentTimeMillis()), id);
    }

    public ArrayNode list() {
        indexLegacyExecutions();
        ArrayNode executions = JSON.createArrayNode();
        for (String id : redis.zrevrange(indexKey(), 0, 99)) {
            ObjectNode payload = read(id);
            if (payload == null) continue;
            ObjectNode execution = (ObjectNode) payload.path("execution").deepCopy();
            JsonNode started = firstEvent(id).path("timestamp");
            if (!started.isMissingNode()) execution.set("startedAt", started.deepCopy());
            executions.add(execution);
        }
        return executions;
    }

    public ObjectNode read(String id) {
        String encoded = redis.hget(key(id), "payload");
        if (encoded == null) return null;
        try {
            return (ObjectNode) JSON.readTree(encoded);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Invalid Redis payload for execution " + id + ".", error);
        }
    }

    /**
     * Commits the transition, its outbox messages (in order), its state visit records and its
     * history events in one Redis script, only if the stored revision is still {@code expectedRevision}.
     */
    public boolean commit(String id, long expectedRevision, ObjectNode payload, List<ObjectNode> outbox,
                          List<ObjectNode> steps, List<ObjectNode> events) {
        long revision = payload.path("execution").path("revision").asLong();
        String status = payload.path("execution").path("status").asText();
        List<String> keys = new ArrayList<>(List.of(key(id), "asl:outbox", eventsKey(id)));
        List<String> args = new ArrayList<>(List.of(Long.toString(expectedRevision), encode(payload),
                Long.toString(revision), status, Integer.toString(outbox.size())));
        for (ObjectNode message : outbox) args.add(encode(message));
        for (ObjectNode step : steps) {
            keys.add(key(id) + ":step:" + step.path("visitId").asText());
            args.add(step.path("visitId").asText());
            args.add(step.path("state").asText());
            args.add(step.path("status").asText());
            args.add(encode(step.path("input")));
            args.add(step.path("inputHash").asText(""));
            args.add(step.has("taskInput") ? encode(step.path("taskInput")) : "");
            args.add(step.path("taskInputHash").asText(""));
            args.add(step.has("result") ? encode(step.path("result")) : "");
            args.add(step.has("output") ? encode(step.path("output")) : "");
            args.add(step.path("outputHash").asText(""));
        }
        for (ObjectNode event : events) args.add(encode(event));
        return Long.valueOf(1).equals(redis.eval(COMMIT_SCRIPT, keys, args));
    }

    /** Appends an event once per {@code dedupeKey}, so a replayed outbox item is not logged twice. */
    public void appendEventOnce(String id, String dedupeKey, ObjectNode event) {
        redis.eval("""
                if redis.call('SADD', KEYS[2], ARGV[1]) == 0 then return 0 end
                redis.call('RPUSH', KEYS[1], ARGV[2])
                redis.call('LTRIM', KEYS[1], -1000, -1)
                return 1
                """, List.of(eventsKey(id), eventsKey(id) + ":seen"), List.of(dedupeKey, encode(event)));
    }

    public ArrayNode events(String id) {
        ArrayNode events = JSON.createArrayNode();
        for (String encoded : redis.lrange(eventsKey(id), 0, -1)) {
            try {
                events.add(JSON.readTree(encoded));
            } catch (JsonProcessingException error) {
                throw new IllegalStateException("Invalid Redis event for execution " + id + ".", error);
            }
        }
        return events;
    }

    public String claimOutbox() {
        return redis.rpoplpush("asl:outbox", "asl:outbox:processing");
    }

    public void acknowledgeOutbox(String item) {
        redis.lrem("asl:outbox:processing", 1, item);
    }

    public void recoverProcessingOutbox() {
        String item;
        while ((item = redis.rpoplpush("asl:outbox:processing", "asl:outbox")) != null) {
            // Items are replayed after a restart; the expected execution revision makes replay idempotent.
        }
    }

    private String key(String id) {
        if (id == null || !id.matches("[A-Za-z0-9_-]{1,80}")) throw new IllegalArgumentException("Invalid execution ID.");
        return "asl:execution:" + id;
    }

    private String eventsKey(String id) {
        return key(id) + ":events";
    }

    private String indexKey() {
        return "asl:executions:index";
    }

    private String indexMigrationKey() {
        return "asl:executions:index:migrated";
    }

    private JsonNode firstEvent(String id) {
        String encoded = redis.lindex(eventsKey(id), 0);
        if (encoded == null) return JSON.nullNode();
        try {
            return JSON.readTree(encoded);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Invalid Redis event for execution " + id + ".", error);
        }
    }

    private void indexLegacyExecutions() {
        if (redis.exists(indexMigrationKey())) return;
        ScanParams params = new ScanParams().match("asl:execution:*").count(500);
        String cursor = ScanParams.SCAN_POINTER_START;
        do {
            ScanResult<String> result = redis.scan(cursor, params);
            for (String candidate : result.getResult()) {
                if (!candidate.matches("asl:execution:[A-Za-z0-9_-]{1,80}")) continue;
                String id = candidate.substring("asl:execution:".length());
                JsonNode startedAt = firstEvent(id).path("timestamp");
                double score = startedAt.asDouble(0);
                redis.zadd(indexKey(), score, id);
            }
            cursor = result.getCursor();
        } while (!ScanParams.SCAN_POINTER_START.equals(cursor));
        redis.set(indexMigrationKey(), "true");
    }

    private String encode(JsonNode node) {
        try {
            return JSON.writeValueAsString(node);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Cannot serialize JSON payload.", error);
        }
    }

    @Override
    public void close() {
        redis.close();
    }
}
