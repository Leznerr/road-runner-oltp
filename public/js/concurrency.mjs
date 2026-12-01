const opLabels = { add: 'Add', edit: 'Edit', delete: 'Delete' };
const maxRows = 10;

// Lists writes made in this browser session with the locking details returned
// by the transaction coordinator. Nothing is fetched; rows come from
// `roadrunner:write` events dispatched by the Orders editor.
export function setupConcurrency(view) {
  const rows = view.querySelector('#write-log-rows');
  const status = view.querySelector('#write-log-status');
  const entries = [];

  function render() {
    rows.replaceChildren(...entries.map((entry) => {
      const row = document.createElement('tr');
      const cells = [
        [opLabels[entry.op] ?? entry.op, false],
        [entry.id, true],
        [entry.writeNode, false],
        [entry.isolationLevel, false],
        [entry.lockWaitMs, true],
        [entry.attempts, true],
        [entry.replication, false],
      ];
      for (const [value, numeric] of cells) {
        const cell = document.createElement('td');
        if (numeric) cell.classList.add('numeric');
        cell.textContent = String(value);
        row.append(cell);
      }
      return row;
    }));
    status.hidden = entries.length > 0;
  }

  document.addEventListener('roadrunner:write', (event) => {
    entries.unshift(event.detail);
    entries.length = Math.min(entries.length, maxRows);
    render();
  });
}
