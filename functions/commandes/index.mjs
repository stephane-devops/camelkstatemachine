import { createServer } from 'node:http';
import amqp from 'amqplib';
import { createClient } from 'redis';
import { ACTIONS } from './actions.mjs';
import { preparerOperation } from './logic.mjs';

const port = Number(process.env.PORT ?? 8080);
const resource = process.env.FUNCTION_RESOURCE;
const action = ACTIONS.find(definition => definition.resource === resource);
if (!action) throw new Error(`Unsupported FUNCTION_RESOURCE: ${resource ?? '(missing)'}`);
const redis = createClient({
  socket: { host: process.env.REDIS_HOST ?? 'redis', port: Number(process.env.REDIS_PORT ?? 6379) },
  password: process.env.REDIS_PASSWORD,
});
redis.on('error', error => console.error('Redis connection error:', error.message));
await redis.connect();

let connection;
let channel;
async function rabbitChannel() {
  if (!channel) {
    connection = await amqp.connect(process.env.RABBITMQ_URL);
    connection.on('error', error => console.error('RabbitMQ connection error:', error.message));
    channel = await connection.createConfirmChannel();
    await channel.assertQueue('asl.task.results', { durable: true });
  }
  return channel;
}

function luaKeys(task, prepared) {
  const idemKey = `asl:idempotency:${task.idempotencyKey}`;
  const documentKey = `asl:document:${task.input.commandeId}`;
  const eventList = 'asl:business:events';
  return {
    keys: [idemKey, documentKey, eventList],
    arguments: [
      JSON.stringify(prepared.result),
      prepared.document ? JSON.stringify(prepared.document) : '',
      prepared.event ? JSON.stringify(prepared.event) : '',
    ],
  };
}

const commitOperation = `
local cached = redis.call('GET', KEYS[1])
if cached then return cached end
if ARGV[2] ~= '' then
  local document = {}
  local existing = redis.call('GET', KEYS[2])
  if existing then document = cjson.decode(existing) end
  local patch = cjson.decode(ARGV[2])
  for key, value in pairs(patch) do document[key] = value end
  redis.call('SET', KEYS[2], cjson.encode(document))
end
if ARGV[3] ~= '' then redis.call('RPUSH', KEYS[3], ARGV[3]) end
redis.call('SET', KEYS[1], ARGV[1])
return ARGV[1]
`;

async function traiter(request) {
  const startedAt = Date.now();
  const task = request?.data ?? request;
  if (!task || typeof task.executionId !== 'string' || typeof task.idempotencyKey !== 'string'
      || task.resource !== resource) {
    throw new Error('Invalid task envelope.');
  }
  const prepared = preparerOperation({ ...task.input, idempotencyKey: task.idempotencyKey }, resource);
  const { keys, arguments: args } = luaKeys(task, prepared);
  const result = await redis.eval(commitOperation, { keys, arguments: args });
  const response = {
    executionId: task.executionId,
    idempotencyKey: task.idempotencyKey,
    result: JSON.parse(result),
    worker: {
      service: process.env.K_SERVICE ?? action.functionName,
      revision: process.env.K_REVISION ?? null,
      startedAt,
      finishedAt: Date.now(),
    },
  };
  const rabbit = await rabbitChannel();
  rabbit.sendToQueue('asl.task.results', Buffer.from(JSON.stringify(response)), {
    persistent: true,
    contentType: 'application/json',
    messageId: task.idempotencyKey,
  });
  await rabbit.waitForConfirms();
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/') {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await traiter(event);
    res.writeHead(204).end();
  } catch (error) {
    console.error('Task rejected:', error.message);
    res.writeHead(500).end();
  }
});

server.listen(port, '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close();
    if (channel) await channel.close();
    if (connection) await connection.close();
    await redis.quit();
  });
}
