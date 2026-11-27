import { createRequest, explainFailure, showState } from './api.mjs';

const labels = {
  reachable: ['Reachable', 'success'],
  unavailable: ['Probe failed', 'error'],
  timeout: ['Timed out', 'warning'],
  unverified: ['Unverified', 'warning'],
};

const overall = {
  healthy: ['Database connectivity healthy', 'success'],
  degraded: ['Database connectivity degraded', 'warning'],
  unavailable: ['Database connectivity unverified', 'warning'],
};

export function setupHealth(view) {
  const button = view.querySelector('#refresh-health');
  const status = view.querySelector('#health-status');
  const observation = view.querySelector('#health-observation');
  const application = view.querySelector('#health-application');
  const time = view.querySelector('#health-time');
  const rows = new Map([...view.querySelectorAll('[data-health-node]')].map((row) => [row.dataset.healthNode, row]));
  const request = createRequest(button, status, 'health');
  const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

  function refresh() {
    if (request.pending) return;
    observation.hidden = true;
    return request.run({
      path: '/health',
      type: 'health',
      loading: 'Checking database health…',
      onSuccess(health) {
        const [title, tone] = overall[health.status];
        const count = health.nodes.filter((node) => node.status === 'reachable').length;
        application.textContent = health.application.nodeId + ' (HTTP reachable)';
        time.dateTime = health.checkedAt;
        time.textContent = timeFormat.format(new Date(health.checkedAt));
        for (const node of health.nodes) {
          const row = rows.get(node.id);
          const [label, nodeTone] = labels[node.status];
          row.dataset.tone = nodeTone;
          row.textContent = label + (node.status === 'unverified' ? '' : ' · ' + node.durationMs + ' ms');
        }
        observation.hidden = false;
        showState(status, title, count + ' of 3 database probes succeeded.', tone);
      },
      onFailure(error) {
        const { title, description } = explainFailure(error, 'health');
        showState(status, 'Database connectivity unverified', title + '. ' + description, 'warning');
      },
    });
  }

  button.addEventListener('click', refresh);
  return { refresh, stop: request.stop };
}
