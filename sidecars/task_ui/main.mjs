/**
 * @fileoverview Task Progress Sidecar Backend (`task_ui`).
 *
 * Serves the Task Progress AuxPane web UI and JSON APIs for inspecting the
 * per-session Task DAG, filtering the graph by hop radius around the selected
 * task or active tasks, and sorting the task list.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HttpResponse, RawSidecarServer } from '../../lib/sidecar_http.mjs';
import {
  exportTaskTreeMarkdown,
  filterGraphByRadius,
  getSessionTaskState,
  sortTasks,
} from '../../lib/task_dag.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ASSETS = {
  '/icons.js': ['icons.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const cachedIndexHtml = readFileSync(join(__dirname, 'index.html'), 'utf-8');
const cachedAssets = new Map(
  Object.entries(STATIC_ASSETS).map(([route, [file, contentType]]) => [
    route,
    { body: readFileSync(join(__dirname, file), 'utf-8'), contentType },
  ])
);

export function createTaskUiServer(options = {}) {
  const app = new RawSidecarServer({
    port: options.port,
    token: options.token,
    failClosed: options.failClosed,
    maxBodyBytes: options.maxBodyBytes,
    allowedHostSuffixes: options.allowedHostSuffixes,
  });
  const storeOptions = options.pluginDataDir
    ? { pluginDataDir: options.pluginDataDir }
    : {};

  app.page('/', () => cachedIndexHtml, { requireAuth: false });
  app.page('/fullscreen', () => cachedIndexHtml, { requireAuth: false });

  for (const [route, { body, contentType }] of cachedAssets.entries()) {
    app.api(route, () => new HttpResponse(body, { contentType }), 'GET', {
      requireAuth: false,
    });
  }

  app.api(
    '/api/state',
    async (data) => {
      const conversationId = String(data.conversationId || '').trim();
      const state = await getSessionTaskState(conversationId, null, storeOptions);
      const centerTaskId = data.centerTaskId || '';
      const radius = data.radius ?? 'all';
      const sortBy = data.sortBy || 'created';
      const order = data.order || 'asc';

      const graphView = filterGraphByRadius(state, {
        centerTaskId,
        radius,
      });
      const sortedTasks = sortTasks(state.tasks, sortBy, order);

      return {
        ...state,
        sortedTasks,
        graphView,
        timestamp: Date.now(),
      };
    },
    'GET',
    { requireAuth: true }
  );

  app.api(
    '/api/export-tree',
    async (data) => {
      const conversationId = String(data.conversationId || '').trim();
      const state = await getSessionTaskState(conversationId, null, storeOptions);
      const rootId = data.rootId ?? data.root_id ?? '';
      return exportTaskTreeMarkdown(state, rootId, {
        algo: data.algo || 'bfs',
        maxDepth: data.maxDepth ?? data.max_depth,
        includeDescription:
          data.includeDescription === 'true' || data.includeDescription === true,
        includeMetadata:
          data.includeMetadata !== 'false' && data.includeMetadata !== false,
      });
    },
    'GET',
    { requireAuth: true }
  );

  return { app };
}

function isEntryPoint(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return metaUrl === pathToFileURL(argv1).href;
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  createTaskUiServer().app.run();
}
