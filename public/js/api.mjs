const unavailable = {
  orders: ['Order search unavailable', 'Order search is not implemented yet.'],
  detail: ['Order lookup unavailable', 'Individual order lookup is not implemented yet.'],
  reports: ['Report generation unavailable', 'Operational reports are not implemented yet.'],
  write: ['Order changes unavailable', 'Adding, editing, and deleting orders is not available on this node.'],
  replication: ['Replication log unavailable', 'This node does not report replication activity.'],
  recovery: ['Recovery status unavailable', 'This node does not report recovery activity.'],
  health: ['Database health unverified', 'This application does not provide live database checks.'],
};

export const healthNodeIds = Object.freeze(['central', 'odd', 'even']);
const healthStates = new Set(['reachable', 'unavailable', 'timeout', 'unverified']);

async function readHealth(response) {
  let body;
  try {
    body = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
  }
  const validDuration = (value) => Number.isFinite(value) && value >= 0;
  const nodeId = body?.application?.nodeId;
  const checkedAt = typeof body?.checkedAt === 'string' ? Date.parse(body.checkedAt) : NaN;
  const nodes = body?.nodes;
  if (body?.application?.status !== 'reachable' || !healthNodeIds.includes(nodeId) ||
      !Number.isFinite(checkedAt) || new Date(checkedAt).toISOString() !== body.checkedAt ||
      !validDuration(body.durationMs) || !Array.isArray(nodes) || nodes.length !== healthNodeIds.length ||
      !nodes.every((node, index) => node?.id === healthNodeIds[index] &&
        healthStates.has(node.status) && validDuration(node.durationMs))) {
    throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
  }
  const count = nodes.filter((node) => node.status === 'reachable').length;
  const expected = count === nodes.length ? 'healthy' : count ? 'degraded' : 'unavailable';
  if (body.status !== expected || response.status !== (expected === 'healthy' ? 200 : 503)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
  }
  return body;
}

const messages = new Map([
  ['UNCERTAIN_COMMIT', ['warning', 'Commit outcome uncertain', 'Verify the order before submitting the operation again.']],
  ['ROLLBACK_FAILED', ['error', 'Rollback could not be confirmed', 'Verify the order state before taking further action.']],
  ['TRANSACTION_ROLLED_BACK', ['error', 'Transaction rolled back', 'The transaction was undone. Check the order before deciding what to do next.']],
  ['FAILED_BEFORE_BEGIN', ['error', 'Transaction did not start', 'The request failed before the transaction began.']],
  ['DB_UNAVAILABLE', ['error', 'Database unavailable', 'The service could not reach the database needed for this request.']],
  ['DB_QUERY_TIMEOUT', ['warning', 'Database query timed out', 'The database may still be processing the request.']],
  ['CLIENT_TIMEOUT', ['warning', 'The request timed out', 'The application did not respond in time. Try again when the connection is stable.']],
  ['NETWORK_ERROR', ['error', 'Could not reach the application', 'Check your connection and try again.']],
  ['UNEXPECTED_RESPONSE', ['error', 'Unexpected response', 'The application returned a format this console cannot display.']],
  ['BAD_REQUEST', ['error', 'Check the request', 'Review the input values and try again.']],
  ['NOT_FOUND', ['error', 'The requested item was not found', 'Check the request and try again.']],
  ['CONFLICT', ['warning', 'The change conflicts with existing data', 'Another order may already use this order number, or the order changed at the same time. Check the order and try again.']],
  ['LOCK_TIMEOUT', ['warning', 'The order is being changed elsewhere', 'Another transaction holds the lock for this order. Try again in a moment.']],
  ['SERVICE_UNAVAILABLE', ['error', 'Service temporarily unavailable', 'Try again later.']],
  ['DATABASE_ERROR', ['error', 'Database request failed', 'Try again later.']],
]);

export class RequestFailure extends Error {
  constructor(code, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function explainFailure(error, feature) {
  if (error.code === 'NOT_IMPLEMENTED') {
    const [title, description] = unavailable[feature];
    return { tone: 'unavailable', title, description };
  }
  const code = error.code === 'VALIDATION_ERROR' ? 'BAD_REQUEST' : error.code;
  const [tone, title, description] = messages.get(code) ??
    messages.get({ 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT', 503: 'SERVICE_UNAVAILABLE' }[error.status]) ??
    ['error', 'Application error', 'The application could not complete the request. Try again later.'];
  return { tone, title, description };
}

export async function readResponse(response, type) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'health' && (response.status === 200 || response.status === 503)) {
    if (contentType !== 'application/json') throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
    return readHealth(response);
  }
  if (!response.ok) {
    let code;
    if (contentType === 'application/json') {
      const body = await response.json().catch((error) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      code = body?.error?.code;
    }
    if (typeof code !== 'string' || !code) {
      throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
    }
    throw new RequestFailure(code, response.status);
  }
  if (type === 'text' && contentType === 'text/plain') return response.text();
  if (type !== 'json' || contentType !== 'application/json') {
    throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
  }
  try {
    return await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new RequestFailure('UNEXPECTED_RESPONSE', response.status);
  }
}

const methods = new Set(['GET', 'POST', 'PATCH', 'DELETE']);

async function send(path, { type = 'json', method = 'GET', body, signal }) {
  if (!methods.has(method)) throw new RequestFailure('UNEXPECTED_RESPONSE');
  const deadline = AbortSignal.timeout(10000);
  const headers = { Accept: type === 'text' ? 'text/plain, application/json' : 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(path, {
      method,
      signal: AbortSignal.any([signal, deadline]),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      redirect: 'error',
    });
    return [await readResponse(response, type), response.headers];
  } catch (error) {
    if (error instanceof RequestFailure || signal.aborted) throw error;
    throw new RequestFailure(deadline.aborted ? 'CLIENT_TIMEOUT' : 'NETWORK_ERROR');
  }
}

export function showState(element, title, description, tone = 'neutral') {
  element.dataset.tone = tone;
  element.querySelector('strong').textContent = title;
  element.querySelector('p').textContent = description;
}

export function createRequest(button, status, feature) {
  let current;
  function stop() {
    const active = Boolean(current);
    current?.abort();
    current = undefined;
    button?.removeAttribute('aria-disabled');
    return active;
  }

  async function run({ path, type = 'json', method = 'GET', body, loading, onSuccess, onFailure }) {
    if (current) return;
    const request = new AbortController();
    current = request;
    button?.setAttribute('aria-disabled', 'true');
    showState(status, loading, '', 'loading');
    try {
      const [value, headers] = await send(path, { type, method, body, signal: request.signal });
      if (current === request) onSuccess(value, headers);
    } catch (error) {
      if (current === request) {
        const { title, description, tone } = explainFailure(error, feature);
        showState(status, title, description, tone);
        onFailure?.(error);
      }
    } finally {
      if (current === request) {
        current = undefined;
        button?.removeAttribute('aria-disabled');
      }
    }
  }

  return { run, stop, get pending() { return Boolean(current); } };
}
