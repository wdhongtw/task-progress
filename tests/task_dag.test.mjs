import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyTaskAction,
  buildEnrichedDagState,
  buildSpanningTree,
  buildTaskSidecarLink,
  createEmptyFoldState,
  exportTaskTreeMarkdown,
  extractTaskStepAction,
  filterGraphByRadius,
  findCycleWithNewDeps,
  findIncompleteSubtasks,
  getSessionTaskState,
  normalizeTaskIdList,
  normalizeTaskStatus,
  resolveSessionTaskFile,
  sortTasks,
} from '../lib/task_dag.mjs';
import { handleToolCall } from '../mcp/task_mcp.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('normalizeTaskIdList and normalizeTaskStatus handle aliases and deduplication', () => {
  assert.deepEqual(normalizeTaskIdList(['B', ' C ', 'B', '']), ['B', 'C']);
  assert.deepEqual(normalizeTaskIdList('B, C, B'), ['B', 'C']);
  assert.equal(normalizeTaskStatus('done'), 'completed');
  assert.equal(normalizeTaskStatus('todo'), 'pending');
  assert.equal(normalizeTaskStatus('in-progress'), 'in_progress');
  assert.equal(normalizeTaskStatus('canceled'), 'cancelled');
  assert.equal(normalizeTaskStatus('invalid_state'), null);
});

test('A > B > D and A > C enforces subtask completion before parent task A can complete', () => {
  const fold = createEmptyFoldState();

  // Register leaf and intermediate subtasks first: D, B (depends on D), C, A (depends on B, C)
  assert.equal(
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: { id: 'D', title: 'Subtask D', status: 'pending' },
      },
      1
    ).ok,
    true
  );
  assert.equal(
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: {
          id: 'B',
          title: 'Subtask B',
          status: 'in_progress',
          depends_on: ['D'],
        },
      },
      2
    ).ok,
    true
  );
  assert.equal(
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: { id: 'C', title: 'Subtask C', status: 'pending' },
      },
      3
    ).ok,
    true
  );
  assert.equal(
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: {
          id: 'A',
          title: 'Root Task A',
          status: 'in_progress',
          depends_on: ['B', 'C'],
        },
      },
      4
    ).ok,
    true
  );

  // Attempting to complete A while B, C, D are incomplete must fail with a descriptive error
  const failA = applyTaskAction(
    fold,
    { toolName: 'task_complete', args: { id: 'A' } },
    5
  );
  assert.equal(failA.ok, false);
  assert.match(failA.error, /Cannot complete task 'A'/);
  assert.match(failA.error, /'B'/);
  assert.match(failA.error, /'C'/);
  assert.match(failA.error, /'D'/);
  assert.match(failA.error, /A > B > D/);

  // Attempting to complete B while D is incomplete must also fail
  const failB = applyTaskAction(
    fold,
    { toolName: 'task_complete', args: { id: 'B' } },
    6
  );
  assert.equal(failB.ok, false);
  assert.match(failB.error, /'D'/);
  assert.match(failB.error, /B > D/);

  // Now complete D -> then B -> then C -> then A succeeds!
  assert.equal(
    applyTaskAction(fold, { toolName: 'task_complete', args: { id: 'D' } }, 7)
      .ok,
    true
  );
  assert.equal(
    applyTaskAction(fold, { toolName: 'task_complete', args: { id: 'B' } }, 8)
      .ok,
    true
  );

  // A still blocked by C
  const failA2 = applyTaskAction(
    fold,
    { toolName: 'task_complete', args: { id: 'A' } },
    9
  );
  assert.equal(failA2.ok, false);
  assert.match(failA2.error, /'C'/);

  // Complete C and then A
  assert.equal(
    applyTaskAction(fold, { toolName: 'task_complete', args: { id: 'C' } }, 10)
      .ok,
    true
  );
  const okA = applyTaskAction(
    fold,
    {
      toolName: 'task_complete',
      args: { id: 'A', note: 'All subtasks finished' },
    },
    11
  );
  assert.equal(okA.ok, true);
  assert.equal(okA.task.status, 'completed');
  assert.equal(okA.task.metadata.completionNote, 'All subtasks finished');
});

test('cycle detection rejects direct and multi-hop cycles with exact cycle path in error message', () => {
  const fold = createEmptyFoldState();
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 'A',
        title: 'Task A',
        depends_on: ['B'],
        create_missing_dependencies: true,
      },
    },
    1
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_update',
      args: {
        id: 'B',
        depends_on: ['D'],
        create_missing_dependencies: true,
      },
    },
    2
  );

  // Self-dependency check
  const selfCycle = applyTaskAction(
    fold,
    {
      toolName: 'task_update',
      args: { id: 'D', add_depends_on: ['D'] },
    },
    3
  );
  assert.equal(selfCycle.ok, false);
  assert.match(selfCycle.error, /cannot depend on itself/);

  // Multi-hop cycle D -> A when A -> B -> D exists
  const cycleRes = applyTaskAction(
    fold,
    {
      toolName: 'task_update',
      args: { id: 'D', add_depends_on: ['A'] },
    },
    4
  );
  assert.equal(cycleRes.ok, false);
  assert.match(cycleRes.error, /Dependency cycle detected: D > A > B > D/);
  assert.deepEqual(findCycleWithNewDeps(fold.tasks, 'D', ['A']), [
    'D',
    'A',
    'B',
    'D',
  ]);
});

test('unknown dependency check provides helpful error message unless create_missing_dependencies is true', () => {
  const fold = createEmptyFoldState();
  const missingRes = applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'A', title: 'Task A', depends_on: ['missing-subtask'] },
    },
    1
  );
  assert.equal(missingRes.ok, false);
  assert.match(
    missingRes.error,
    /Unknown subtask dependency ID\(s\) in depends_on for task 'A': 'missing-subtask'/
  );

  const autoCreateRes = applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 'A',
        title: 'Task A',
        depends_on: ['B'],
        create_missing_dependencies: true,
      },
    },
    2
  );
  assert.equal(autoCreateRes.ok, true);
  assert.equal(fold.tasks.has('B'), true);
  assert.equal(fold.tasks.get('B').status, 'pending');
});

test('degrees, blocked state, and list sorting work across created, in_degree, out_degree, and topological order', () => {
  const fold = createEmptyFoldState();
  // Create D, B (depends on D), C (depends on D), A (depends on B, C)
  applyTaskAction(
    fold,
    { toolName: 'task_register', args: { id: 'D', title: 'Leaf D' } },
    1
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'B', title: 'Branch B', depends_on: ['D'] },
    },
    2
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'C', title: 'Branch C', depends_on: ['D'] },
    },
    3
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'A', title: 'Root A', depends_on: ['B', 'C'] },
    },
    4
  );

  const state = buildEnrichedDagState(fold);
  const byId = new Map(state.tasks.map((t) => [t.id, t]));

  // Check degrees:
  // A has 0 parents (inDegree=0) and 2 subtasks B, C (outDegree=2)
  assert.equal(byId.get('A').inDegree, 0);
  assert.equal(byId.get('A').outDegree, 2);
  assert.equal(byId.get('A').isBlocked, true);

  // D is depended on by both B and C (inDegree=2) and has 0 subtasks (outDegree=0)
  assert.equal(byId.get('D').inDegree, 2);
  assert.equal(byId.get('D').outDegree, 0);
  assert.equal(byId.get('D').isBlocked, false);
  assert.equal(byId.get('D').isReady, undefined);

  // Sort by in_degree descending -> D first
  const byInDesc = sortTasks(state.tasks, 'in_degree', 'desc');
  assert.equal(byInDesc[0].id, 'D');

  // Sort by out_degree descending -> A first
  const byOutDesc = sortTasks(state.tasks, 'out_degree', 'desc');
  assert.equal(byOutDesc[0].id, 'A');

  // Sort by topological order -> A before B, C before D
  const byTopo = sortTasks(state.tasks, 'topological', 'asc').map((t) => t.id);
  assert.equal(byTopo[0], 'A');
  assert.equal(byTopo[byTopo.length - 1], 'D');
});

test('filterGraphByRadius supports single center, multi-source centers, active frontier, and empty active fallback', () => {
  const fold = createEmptyFoldState();
  // Branch 1: A > B > C > D > E
  for (const id of ['E', 'D', 'C', 'B', 'A']) {
    const nextMap = { A: ['B'], B: ['C'], C: ['D'], D: ['E'], E: [] };
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: { id, title: `Task ${id}`, depends_on: nextMap[id] },
      },
      1
    );
  }
  // Disjoint Branch 2: X > Y > Z
  for (const id of ['Z', 'Y', 'X']) {
    const nextMap = { X: ['Y'], Y: ['Z'], Z: [] };
    applyTaskAction(
      fold,
      {
        toolName: 'task_register',
        args: { id, title: `Task ${id}`, depends_on: nextMap[id] },
      },
      2
    );
  }

  // No in_progress tasks yet -> radius filter without explicit center falls back to full graph
  const idleState = buildEnrichedDagState(fold);
  const noActive = filterGraphByRadius(idleState, { radius: 1 });
  assert.equal(noActive.isFiltered, false);
  assert.equal(noActive.centerMode, 'none');
  assert.deepEqual(noActive.centerTaskIds, []);
  assert.equal(noActive.nodes.length, 8);

  // Explicit single center on C with radius 1 -> B (dependent), C (center), D (subtask)
  const r1 = filterGraphByRadius(idleState, { centerTaskId: 'C', radius: 1 });
  assert.equal(r1.isFiltered, true);
  assert.equal(r1.centerMode, 'explicit');
  assert.deepEqual(r1.centerTaskIds, ['C']);
  assert.deepEqual(
    r1.nodes.map((n) => n.id).sort(),
    ['B', 'C', 'D']
  );
  assert.equal(r1.edges.length, 2);
  assert.equal(r1.distances.C, 0);
  assert.equal(r1.distances.B, 1);
  assert.equal(r1.distances.D, 1);
  assert.equal(r1.hiddenNodes, 5);

  // Explicit multi-source centers on ['E', 'Z'] with radius 1 -> D, E, Y, Z
  const multiExplicit = filterGraphByRadius(idleState, {
    centerTaskIds: ['E', 'Z'],
    radius: 1,
  });
  assert.equal(multiExplicit.isFiltered, true);
  assert.equal(multiExplicit.centerMode, 'explicit');
  assert.deepEqual(multiExplicit.centerTaskIds, ['E', 'Z']);
  assert.deepEqual(
    multiExplicit.nodes.map((n) => n.id).sort(),
    ['D', 'E', 'Y', 'Z']
  );
  assert.equal(multiExplicit.distances.E, 0);
  assert.equal(multiExplicit.distances.Z, 0);
  assert.equal(multiExplicit.distances.D, 1);
  assert.equal(multiExplicit.distances.Y, 1);

  // Mark E and Y as in_progress -> implicit active frontier (no explicit center) with radius 1
  applyTaskAction(
    fold,
    { toolName: 'task_update', args: { id: 'E', status: 'in_progress' } },
    3
  );
  applyTaskAction(
    fold,
    { toolName: 'task_update', args: { id: 'Y', status: 'in_progress' } },
    4
  );
  const activeState = buildEnrichedDagState(fold);
  const activeFrontier = filterGraphByRadius(activeState, { radius: 1 });
  assert.equal(activeFrontier.isFiltered, true);
  assert.equal(activeFrontier.centerMode, 'active');
  assert.deepEqual(activeFrontier.centerTaskIds.sort(), ['E', 'Y']);
  assert.deepEqual(
    activeFrontier.nodes.map((n) => n.id).sort(),
    ['D', 'E', 'X', 'Y', 'Z']
  );
  assert.equal(activeFrontier.hiddenNodes, 3);

  // Radius 'all' returns all 8 nodes
  const rAll = filterGraphByRadius(activeState, {
    centerTaskId: 'C',
    radius: 'all',
  });
  assert.equal(rAll.isFiltered, false);
  assert.equal(rAll.nodes.length, 8);
});

test('spanning tree export formats A > B > D and A > C and handles diamond DAGs in BFS vs DFS', () => {
  const fold = createEmptyFoldState();
  // Build A > B > D and A > C (plus diamond edge C > D)
  // Also make B > E > F and C > F so F is at depth 3 via B>E>F and depth 2 via C>F
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'D', title: 'Task D', status: 'completed' },
    },
    1
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'F', title: 'Shared Leaf F', status: 'completed' },
    },
    2
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'E', title: 'Task E', status: 'completed', depends_on: ['F'] },
    },
    3
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 'B',
        title: 'Task B',
        status: 'in_progress',
        depends_on: ['D', 'E'],
      },
    },
    4
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 'C',
        title: 'Task C',
        status: 'completed',
        depends_on: ['F'],
      },
    },
    5
  );
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 'A',
        title: 'Task A',
        status: 'pending',
        depends_on: ['B', 'C'],
        metadata: { priority: 'P0' },
      },
    },
    6
  );

  const state = buildEnrichedDagState(fold);

  // BFS spanning tree from A:
  // Level 0: A
  // Level 1: B, C
  // Level 2: D (under B), E (under B), F (under C, because C is at level 1 whereas E is at level 2!)
  const bfsExport = exportTaskTreeMarkdown(state, 'A', { algo: 'bfs' });
  assert.equal(bfsExport.ok, true);
  const cNodeBfs = bfsExport.roots[0].children.find((n) => n.id === 'C');
  assert.deepEqual(
    cNodeBfs.children.map((n) => n.id),
    ['F']
  );

  // DFS spanning tree from A:
  // Explores A -> B -> D, then B -> E -> F before visiting C! So F is placed under E in DFS.
  const dfsExport = exportTaskTreeMarkdown(state, 'A', { algo: 'dfs' });
  assert.equal(dfsExport.ok, true);
  const bNodeDfs = dfsExport.roots[0].children.find((n) => n.id === 'B');
  const eNodeDfs = bNodeDfs.children.find((n) => n.id === 'E');
  assert.deepEqual(
    eNodeDfs.children.map((n) => n.id),
    ['F']
  );

  // Verify Markdown output structure
  assert.match(bfsExport.markdown, /^- \[ \] \*\*Task A\*\* \(`A`\)/m);
  assert.match(bfsExport.markdown, /^  - \[ \] \*\*Task B\*\* \(`B`\)/m);
  assert.match(bfsExport.markdown, /^    - \[x\] \*\*Task D\*\* \(`D`\)/m);
  assert.match(bfsExport.markdown, /^  - \[x\] \*\*Task C\*\* \(`C`\)/m);
});

test('getSessionTaskState and handleToolCall persist per-session task DAG in PLUGIN_DATA', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-test-'));
  try {
    const convId = 'conv-plugin-data-1';
    const meta = { 'antigravity.google/conversation_id': convId };

    const regSub = await handleToolCall(
      {
        name: 'task_register',
        arguments: {
          id: 'sub-1',
          title: 'Subtask 1',
          status: 'completed',
        },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(regSub.isError, false);

    const regRoot = await handleToolCall(
      {
        name: 'task_register',
        arguments: {
          id: 'root-1',
          title: 'Root Task 1',
          status: 'in_progress',
          depends_on: ['sub-1'],
        },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(regRoot.isError, false);

    const compRoot = await handleToolCall(
      {
        name: 'task_complete',
        arguments: {
          id: 'root-1',
          note: 'Completed in session',
        },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(compRoot.isError, false);

    const state = await getSessionTaskState(convId, null, { pluginDataDir });
    assert.equal(state.summary.total, 2);
    assert.equal(state.summary.completed, 2);
    assert.equal(state.summary.completionPercent, 100);

    const rootTask = state.tasks.find((t) => t.id === 'root-1');
    assert.equal(rootTask.status, 'completed');
    assert.equal(rootTask.metadata.completionNote, 'Completed in session');

    const mcpRes = await handleToolCall(
      {
        name: 'task_export_tree',
        arguments: { root_id: 'root-1', algo: 'bfs' },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(mcpRes.isError, false);
    const parsed = JSON.parse(mcpRes.content[0].text);
    assert.equal(parsed.ok, true);
    assert.match(parsed.markdown, /Root Task 1/);
    assert.match(parsed.markdown, /Subtask 1/);
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('task_delete removes task and cleans up parent depends_on references', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-del-'));
  try {
    const convId = 'conv-delete-1';
    const meta = { 'antigravity.google/conversation_id': convId };

    await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'D', title: 'Task D' },
        _meta: meta,
      },
      { pluginDataDir }
    );
    await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'B', title: 'Task B', depends_on: ['D'] },
        _meta: meta,
      },
      { pluginDataDir }
    );
    await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'A', title: 'Task A', depends_on: ['B'] },
        _meta: meta,
      },
      { pluginDataDir }
    );

    const delRes = await handleToolCall(
      {
        name: 'task_delete',
        arguments: { id: 'B' },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(delRes.isError, false);
    const parsed = JSON.parse(delRes.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.deletedTaskId, 'B');
    assert.equal(parsed.summary.total, 2);

    const state = await getSessionTaskState(convId, null, { pluginDataDir });
    const taskA = state.tasks.find((t) => t.id === 'A');
    assert.deepEqual(taskA.dependsOn, []);
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('extractTaskStepAction parses historical DONE MCP tool steps', () => {
  const action = extractTaskStepAction({
    type: 'CORTEX_STEP_TYPE_MCP_TOOL',
    status: 'CORTEX_STEP_STATUS_DONE',
    mcpTool: {
      toolCall: {
        id: 'tc-1',
        name: 'mcp_task-progress_task_task_register',
        argumentsJson: JSON.stringify({ id: 't1', title: 'Task 1' }),
      },
    },
  });
  assert.equal(action.toolName, 'task_register');
  assert.equal(action.args.id, 't1');

  const running = extractTaskStepAction({
    type: 'CORTEX_STEP_TYPE_MCP_TOOL',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    mcpTool: {
      toolCall: {
        id: 'tc-2',
        name: 'mcp_task-progress_task_task_register',
        argumentsJson: JSON.stringify({ id: 't2', title: 'Task 2' }),
      },
    },
  });
  assert.equal(running, null);
});

test('metadata enforces str -> str mapping and supports key deletion', () => {
  const fold = createEmptyFoldState();

  const badRes = applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 't1',
        title: 'Task 1',
        metadata: { tags: ['a', 'b'] },
      },
    },
    1
  );
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /str -> str mapping/);

  const okRes = applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: {
        id: 't1',
        title: 'Task 1',
        metadata: { priority: 'P0', owner: 'alice' },
      },
    },
    2
  );
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.task.metadata, { priority: 'P0', owner: 'alice' });

  const updRes = applyTaskAction(
    fold,
    {
      toolName: 'task_update',
      args: {
        id: 't1',
        metadata: { owner: '', file: '/abs/path.js' },
      },
    },
    3
  );
  assert.equal(updRes.ok, true);
  assert.deepEqual(updRes.task.metadata, {
    priority: 'P0',
    file: '/abs/path.js',
  });
});

test('buildTaskSidecarLink and buildEnrichedDagState populate canonical sidecarUri and markdownPill', () => {
  const link = buildTaskSidecarLink('demo-task', 'Implement Feature');
  assert.equal(
    link.sidecarUri,
    'sidecar://task-progress/task_ui/?task=demo-task&auto_open=false'
  );
  assert.equal(
    link.markdownPill,
    '[`#demo-task` · Implement Feature](sidecar://task-progress/task_ui/?task=demo-task&auto_open=false)'
  );

  const fold = createEmptyFoldState();
  applyTaskAction(
    fold,
    {
      toolName: 'task_register',
      args: { id: 'demo-task', title: 'Implement Feature' },
    },
    1
  );
  const state = buildEnrichedDagState(fold);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].sidecarUri, link.sidecarUri);
  assert.equal(state.tasks[0].markdownPill, link.markdownPill);
  assert.equal('focusedTaskId' in state, false);
  assert.equal('isFocused' in state.tasks[0], false);
});

test('task_export_tree defaults to all top-level roots and task_focus is removed from MCP', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-export-'));
  try {
    const convId = 'conv-export-roots';
    const meta = { 'antigravity.google/conversation_id': convId };

    await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'leaf-1', title: 'Leaf 1' },
        _meta: meta,
      },
      { pluginDataDir }
    );
    const regRootA = await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'root-a', title: 'Root A', depends_on: ['leaf-1'] },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(regRootA.isError, false);
    assert.equal('focusedTaskId' in JSON.parse(regRootA.content[0].text), false);

    await handleToolCall(
      {
        name: 'task_register',
        arguments: { id: 'root-b', title: 'Root B' },
        _meta: meta,
      },
      { pluginDataDir }
    );

    const exportRes = await handleToolCall(
      {
        name: 'task_export_tree',
        arguments: {},
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(exportRes.isError, false);
    const parsedExport = JSON.parse(exportRes.content[0].text);
    assert.deepEqual(parsedExport.rootIds, ['root-a', 'root-b']);
    assert.match(parsedExport.markdown, /\*\*Root A\*\*/);
    assert.match(parsedExport.markdown, /\*\*Leaf 1\*\*/);
    assert.match(parsedExport.markdown, /\*\*Root B\*\*/);

    const listRes = await handleToolCall(
      {
        name: 'task_list',
        arguments: {},
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(listRes.isError, false);
    assert.equal('focusedTaskId' in JSON.parse(listRes.content[0].text), false);

    const focusRes = await handleToolCall(
      {
        name: 'task_focus',
        arguments: { id: 'root-a' },
        _meta: meta,
      },
      { pluginDataDir }
    );
    assert.equal(focusRes.isError, true);
    assert.match(focusRes.content[0].text, /Unknown tool/);
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('readSessionFoldState ignores legacy focusedTaskId/focusedStep fields cleanly', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-legacy-'));
  try {
    const convId = 'conv-legacy-focus';
    const sessionFile = resolveSessionTaskFile(convId, { pluginDataDir });
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(
      sessionFile,
      JSON.stringify(
        {
          conversationId: convId,
          focusedTaskId: 'legacy-1',
          focusedStep: 4,
          nextCreatedOrder: 1,
          nextStepIndex: 5,
          tasks: [
            {
              id: 'legacy-1',
              title: 'Legacy Task',
              description: '',
              status: 'in_progress',
              dependsOn: [],
              metadata: {},
              createdOrder: 0,
              createdStep: 1,
              updatedStep: 2,
            },
          ],
        },
        null,
        2
      ),
      'utf-8'
    );

    const state = await getSessionTaskState(convId, null, { pluginDataDir });
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0].id, 'legacy-1');
    assert.equal('focusedTaskId' in state, false);

    // Subsequent write drops legacy focus fields from disk
    const updated = await getSessionTaskState(
      convId,
      {
        toolName: 'task_update',
        args: { id: 'legacy-1', title: 'Updated Legacy Task' },
      },
      { pluginDataDir }
    );
    assert.equal(updated.actionOk, true);
    const persisted = JSON.parse(readFileSync(sessionFile, 'utf-8'));
    assert.equal('focusedTaskId' in persisted, false);
    assert.equal('focusedStep' in persisted, false);
    assert.equal(persisted.tasks[0].title, 'Updated Legacy Task');
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

if (failed > 0) {
  process.exit(1);
}
console.log(`All ${tests.length} tests passed.`);
