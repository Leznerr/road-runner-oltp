import { createRequest, RequestFailure, showState } from './api.mjs';

const nodeIds = new Set(['central', 'odd', 'even']);
const ops = { insert: 'Add', update: 'Edit', delete: 'Delete' };
const actions = {
  inserted: 'Inserted',
  updated: 'Updated',
  deleted: 'Deleted',
  'already-applied': 'Already applied',
};

function readEvents(value) {
  if (!value || !nodeIds.has(value.nodeId) || !Array.isArray(value.events)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE');
  }
  for (const event of value.events) {
    if (!event || typeof event.at !== 'string' || !Object.hasOwn(ops, event.op) ||
        !['applied', 'failed'].includes(event.status)) {
      throw new RequestFailure('UNEXPECTED_RESPONSE');
    }
  }
  return value;
}

function describeResult(event) {
  if (event.status === 'failed') return 'Failed (' + (event.code || 'unknown') + ')';
  const label = actions[event.action] ?? 'Applied';
  return event.divergedColumns?.length ? label + ', target newer in ' + event.divergedColumns.join(', ') : label;
}

// Shows the propagations this app instance performed, newest first, so a demo
// can show both directions (central -> fragment and fragment -> central).
export function setupReplication(view) {
  const button = view.querySelector('#refresh-replication');
  const rows = view.querySelector('#replication-rows');
  const status = view.querySelector('#replication-status');
  const request = createRequest(button, status, 'replication');

  function render({ nodeId, events }) {
    rows.replaceChildren(...events.map((event) => {
      const row = document.createElement('tr');
      const cells = [
        [new Date(event.at).toLocaleTimeString(), false],
        [ops[event.op], false],
        [event.id ?? '', true],
        [(event.sourceNode ?? '?') + ' → ' + (event.targetNode ?? '?'), false],
        [describeResult(event), false],
        [event.columns?.length ? event.columns.join(', ') : '—', false],
        [event.durationMs, true],
      ];
      for (const [text, numeric] of cells) {
        const cell = document.createElement('td');
        if (numeric) cell.classList.add('numeric');
        cell.textContent = String(text);
        row.append(cell);
      }
      return row;
    }));
    if (events.length) {
      showState(status, events.length + ' recent propagation' + (events.length === 1 ? '' : 's'), 'Served by the ' + nodeId + ' node.', 'success');
    } else {
      showState(status, 'No propagations yet', 'Changes made through the ' + nodeId + ' node appear here.');
    }
  }

  function refresh() {
    request.run({
      path: '/api/replication/events',
      loading: 'Loading propagations…',
      onSuccess(value) {
        render(readEvents(value));
      },
    });
  }

  button.addEventListener('click', refresh);
  return { refresh, stop: request.stop };
}
