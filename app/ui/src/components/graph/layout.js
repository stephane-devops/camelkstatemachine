import dagre from '@dagrejs/dagre';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const TYPES = ['Pass', 'Task', 'Choice', 'Succeed', 'Fail', 'Parallel', 'Map'];
const CONTAINERS = ['Parallel', 'Map'];
const JOIN = { width: 112, height: 26 };

/**
 * Lays out an ASL definition with dagre. Parallel and Map states become containers: the state itself at the
 * top, one cluster per branch (or the item processor) and a join node that collects the results before Next.
 */
export function layoutDefinition(definition) {
  const graph = new dagre.graphlib.Graph({ multigraph: true, compound: true });
  graph.setGraph({ rankdir: 'TB', ranksep: 8, nodesep: 22, marginx: 18, marginy: 18 });
  const ids = new Map(); // state name -> node id; names are unique across the whole machine, as in ASL
  const exits = new Map(); // state name -> node id its outgoing transitions leave from
  const clusters = [];
  const joins = [];
  const edges = [];
  let sequence = 0;
  const nextId = prefix => `${prefix}${sequence++}`;

  function connect(fromName, fromId, toId, label, to) {
    graph.setEdge(fromId, toId, { label, from: fromName, to, key: `${fromName}|${label}|${to}`,
      width: label === 'Next' ? 0 : 48, height: label === 'Next' ? 0 : 16, labelpos: 'c' }, `${fromId}|${label}`);
  }

  // Adds a States/StartAt scope; returns the ids that end the scope successfully (End: true or Succeed).
  function addScope(scope, where, parent) {
    const states = scope?.States;
    if (!isObject(states) || !Object.keys(states).length) throw new Error(`${where}: provide a non-empty States object.`);
    if (!Object.hasOwn(states, scope.StartAt)) throw new Error(`${where}: StartAt must name an existing state.`);
    const names = Object.keys(states);
    for (const name of names) {
      if (ids.has(name)) throw new Error(`${name}: state names must be unique, including inside branches.`);
      const state = states[name];
      if (!isObject(state) || !TYPES.includes(state.Type)) throw new Error(`${name}: unsupported or missing state type.`);
      if ('Catch' in state || 'Retry' in state) throw new Error(`${name}: Catch and Retry are not supported.`);
      if (['Fail', 'Succeed', 'Choice'].includes(state.Type) && ('Next' in state || 'End' in state)) {
        throw new Error(`${name}: ${state.Type} does not accept a top-level Next or End.`);
      }
      const id = nextId('n');
      ids.set(name, id);
      exits.set(name, id);
      graph.setNode(id, { name, state, path: where, width: Math.min(256, Math.max(168, name.length * 8 + 22)), height: 54 });
      if (parent) graph.setParent(id, parent);
      if (CONTAINERS.includes(state.Type)) addContainer(name, state, id, parent);
    }
    const ends = [];
    for (const name of names) {
      const state = states[name];
      const from = exits.get(name);
      const to = (target, label) => {
        if (!Object.hasOwn(states, target)) {
          throw new Error(`${name}: ${label} must point to an existing state${where ? ` in ${where}` : ''}.`);
        }
        connect(name, from, ids.get(target), label, target);
      };
      if (state.Type === 'Choice') {
        if (!Array.isArray(state.Choices)) throw new Error(`${name}: provide a Choices array.`);
        state.Choices.forEach((rule, i) => to(rule?.Next, `Rule ${i + 1}`));
        to(state.Default, 'Default');
      } else if (state.Type === 'Succeed') ends.push([name, from]);
      else if (state.Type !== 'Fail') {
        if (state.End === true && 'Next' in state) throw new Error(`${name}: use Next or End, not both.`);
        if (state.End === true) ends.push([name, from]);
        else to(state.Next, 'Next');
      }
    }
    return { start: ids.get(scope.StartAt), startName: scope.StartAt, ends };
  }

  function addContainer(name, state, id, parent) {
    const box = nextId('c');
    graph.setNode(box, { cluster: true, kind: state.Type, owner: name, label: name });
    if (parent) graph.setParent(box, parent);
    graph.setParent(id, box);
    const join = nextId('j');
    graph.setNode(join, { join: true, owner: name, label: state.Type === 'Map' ? 'Collect results' : 'Join branches', ...JOIN });
    graph.setParent(join, box);
    joins.push(join);
    exits.set(name, join);
    let scopes;
    if (state.Type === 'Parallel') {
      if (!Array.isArray(state.Branches) || !state.Branches.length) throw new Error(`${name}: provide a non-empty Branches array.`);
      scopes = state.Branches.map((branch, i) => [branch, `${name}[${i}]`, `Branch ${i + 1}`]);
    } else {
      const processor = state.ItemProcessor ?? state.Iterator;
      if ((state.ItemProcessor === undefined) === (state.Iterator === undefined)) {
        throw new Error(`${name}: provide exactly one of ItemProcessor or Iterator.`);
      }
      scopes = [[processor, `${name}[*]`, 'Each item']];
    }
    scopes.forEach(([scope, where, label]) => {
      const lane = nextId('c');
      graph.setNode(lane, { cluster: true, kind: 'Branch', owner: name, label });
      graph.setParent(lane, box);
      const { start, startName, ends } = addScope(scope, where, lane);
      connect(name, id, start, label, startName);
      ends.forEach(([endName, endId]) => connect(endName, endId, join, 'Next', `${name} results`));
    });
  }

  if (!isObject(definition)) throw new Error('Provide an ASL definition object.');
  const root = addScope(definition, '', null);
  dagre.layout(graph);
  const depth = id => { let d = 0; for (let p = graph.parent(id); p; p = graph.parent(p)) d++; return d; };
  for (const id of graph.nodes()) {
    const node = graph.node(id);
    if (node.cluster) clusters.push({ ...node, id, depth: depth(id) });
  }
  for (const id of graph.edges()) edges.push(graph.edge(id));
  return {
    ...graph.graph(),
    start: root.startName,
    nodes: [...ids.values()].map(id => graph.node(id)),
    joins: joins.map(id => ({ ...graph.node(id), id })),
    clusters: clusters.sort((a, b) => a.depth - b.depth),
    edges,
  };
}
