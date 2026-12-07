import React from 'react';
import { ScheduledTasksCard } from '../../src/frontend/components/ScheduledTasksCard';
import type { ScheduledTask, TaskRunRecord } from '../../src/frontend/types';

const TASK: ScheduledTask = {
  id: 'task-1',
  name: 'Daily report',
  schedule: '0 9 * * *',
  prompt: 'Write a report',
  seedScript: 'echo seed-data',
  resultScript: 'tee /tmp/out.txt',
  enabled: true,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

const DISABLED_TASK: ScheduledTask = {
  ...TASK,
  id: 'task-2',
  name: 'Disabled task',
  enabled: false,
};

const RUN: TaskRunRecord = {
  runId: 'run-1',
  taskId: 'task-1',
  taskName: 'Daily report',
  trigger: 'schedule',
  startedAt: Date.now(),
  finishedAt: Date.now() + 5000,
  status: 'success',
};

const RUNNING_RUN: TaskRunRecord = {
  ...RUN,
  runId: 'run-2',
  taskId: 'task-2',
  taskName: 'Disabled task',
  trigger: 'manual',
  status: 'running',
};

const RUN_LOG = {
  ...RUN,
  prompt: 'Write a report\n\nData:\nseed-data',
  seedOutput: 'seed-data',
  agentResult: 'The report content',
  resultScriptOutput: 'saved',
  log: [
    { t: 1757076000000, line: 'Run started (trigger: schedule)' },
    { t: 1757076060000, line: 'Run completed successfully' },
  ],
};

let responseData: any;

function installFetchStub(win: any, handler: (u: string, init: any) => any) {
  win.fetch = (input: any, init: any) =>
    Promise.resolve({ json: () => Promise.resolve(handler(String(input), init)) });
}

function stubFetch() {
  // Component tests run in an already-loaded page — cy.intercept and
  // window:before:load don't apply, so stub window.fetch directly.
  cy.window({ log: false }).then((win) => {
    installFetchStub(win, (u) => {
      if (u.includes('/api/v1/scheduler/tasks') && !u.includes('/run') && !u.includes('/runs/')) {
        return { success: true, data: responseData };
      }
      if (u.includes('/runs/')) {
        return { success: true, data: RUN_LOG };
      }
      if (u.includes('/api/v1/session/models')) {
        return { success: true, data: [
          { provider: '9router', id: 'mimo-v2.5-all', name: 'Mimo' },
          { provider: '9router', id: 'glm-5.3-flash', name: 'GLM Flash' },
        ] };
      }
      return { success: true };
    });
  });
}

/** Capture the JSON body of a scheduler POST — returns a getter for assertions. */
function captureSchedulerPost() {
  let posted: any = null;
  cy.window({ log: false }).then((win) => {
    installFetchStub(win, (u, init) => {
      if (u.includes('/api/v1/scheduler/tasks') && !u.includes('/run') && !u.includes('/runs/')) {
        if (init?.method === 'POST') {
          try { posted = JSON.parse(init.body); } catch {}
        }
        return { success: true, data: { tasks: [], runs: [] } };
      }
      if (u.includes('/api/v1/sessions')) {
        return { success: true, data: [{ id: 'session-2', sessionName: 'Reports' }] };
      }
      return { success: true };
    });
  });
  return () => posted;
}

describe('ScheduledTasksCard', () => {
  describe('list view', () => {
    it('shows the empty state when there are no tasks', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-empty').should('contain', 'No scheduled tasks yet');
    });

    it('renders tasks with name, schedule description and cron expression', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-task').should('have.length', 1);
      cy.get('.scheduled-task-name').should('contain', 'Daily report');
      cy.get('.scheduled-task-schedule').should('contain', 'Daily at 09:00');
      cy.get('.scheduled-task-schedule').should('contain', '0 9 * * *');
    });

    it('shows one-off tasks instead of their cron schedule', () => {
      stubFetch();
      responseData = { tasks: [{ ...TASK, once: true }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-task-schedule').should('have.text', 'one-off (runs once)');
      cy.get('.scheduled-task-schedule').should('not.contain', '0 9 * * *');
      cy.get('.scheduled-task-detail').should('not.contain', 'One-off (runs once)');
    });

    it('shows enabled/disabled state', () => {
      stubFetch();
      responseData = { tasks: [TASK, DISABLED_TASK], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-enabled-dot.on').should('exist');
      cy.get('.scheduled-enabled-dot.off')
        .should('exist')
        .and('have.attr', 'title', 'Disabled');
    });

    it('shows seed and result script summaries only to admins', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} userRole="admin" />);
      cy.get('.scheduled-task-detail').should('contain', 'echo seed-data');
      cy.get('.scheduled-task-detail').should('contain', 'tee /tmp/out.txt');
    });

    it('hides task scripts from non-admin users', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} userRole="control" />);
      cy.get('.scheduled-task-detail').should('not.exist');
      cy.get('.scheduled-edit-btn').click();
      cy.get('.scheduled-input-seed, .scheduled-input-result').should('not.exist');
    });

    it('form shows model selector with default and saved task persists the chosen model', () => {
      let posted: any = null;
      cy.window({ log: false }).then((win) => {
        installFetchStub(win, (u, init) => {
          if (u.includes('/api/v1/scheduler/tasks') && !u.includes('/run') && !u.includes('/runs/')) {
            if (init?.method === 'POST') {
              try { posted = JSON.parse(init.body); } catch {}
              return { success: true, data: { ...TASK, ...posted } };
            }
            return { success: true, data: { tasks: [], runs: [] } };
          }
          if (u.includes('/api/v1/session/models')) {
            return { success: true, data: [
              { provider: '9router', id: 'mimo-v2.5-all', name: 'Mimo' },
            ] };
          }
          return { success: true };
        });
      });
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-model').should('exist')
        .find('option').first().should('contain', "Default (user's pi setting)");
      cy.get('.scheduled-input-model').find('option').should('contain', 'Mimo');
      cy.get('.scheduled-input-model').select('9router/mimo-v2.5-all');
      cy.get('.scheduled-input-name').type('Model task');
      cy.get('.scheduled-input-prompt').type('hello');
      cy.get('.scheduled-save-btn').click();
      cy.wrap(null).should(() => {
        expect(posted).to.not.be.null;
        expect(posted.model).to.equal('9router/mimo-v2.5-all');
      });
    });

    it('shows a loading state initially', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-loading').should('contain', 'Loading scheduled tasks');
      cy.get('.scheduled-empty').should('exist');
    });

    it('shows the New Task button', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').should('contain', 'New Task');
    });

    it('shows not-connected warning when SSE is down', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={false} />);
      cy.get('.alert.warning').should('contain', 'Not connected');
    });
  });

  describe('runs', () => {
    it('expands runs and lists statuses', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [RUN] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-runs').should('not.exist');
      cy.get('.scheduled-toggle-runs-btn').click();
      cy.get('.scheduled-runs').should('exist');
      cy.get('.sched-run-status').should('contain', 'success');
      cy.get('.sched-run-trigger').should('contain', 'schedule');
    });

    it('shows running status for in-flight runs', () => {
      stubFetch();
      responseData = { tasks: [TASK, DISABLED_TASK], runs: [RUNNING_RUN] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      // Scoped to the running task's row — the default sort (last run) puts
      // it first, so positional indexes are not stable.
      cy.get('.scheduled-task').contains('Disabled task').parents('.scheduled-task')
        .find('.scheduled-toggle-runs-btn').click();
      cy.get('.sched-run-status').should('contain', 'running');
      cy.get('.sched-run-status.sched-run-running').should('exist');
    });

    it('disables Run now while a run is in flight', () => {
      stubFetch();
      responseData = { tasks: [DISABLED_TASK], runs: [RUNNING_RUN] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-run-btn').should('be.disabled');
      cy.get('.scheduled-run-btn').should('contain', 'Running…');
    });

    it('opens the run log viewer', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [RUN] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-toggle-runs-btn').click();
      cy.get('.sched-run-log-btn').click();
      // Modal with log content
      cy.get('.modal-status', { timeout: 5000 }).should('exist');
    });

    it('Run now triggers a run request and refreshes', () => {
      let runRequested = false;
      cy.window({ log: false }).then((win) => {
        installFetchStub(win, (u, init) => {
          if (u.endsWith('/run') && init?.method === 'POST') {
            runRequested = true;
            return { success: true, data: { runId: 'run-x' } };
          }
          return { success: true, data: { tasks: [TASK], runs: [] } };
        });
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-run-btn').click();
      cy.wrap(null).should(() => {
        expect(runRequested).to.be.true;
      });
    });
  });

  describe('form', () => {
    it('opens an empty form for new tasks', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.card-title').should('contain', 'New Scheduled Task');
      cy.get('.scheduled-input-name').should('have.value', '');
      cy.get('.scheduled-input-schedule').should('have.value', '*/15 * * * *');
      cy.get('.scheduled-input-prompt').should('have.value', '');
      cy.get('.scheduled-input-enabled').closest('.field')
        .next('.scheduled-form-actions').should('exist');
    });

    it('prefills the form when editing a task', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-edit-btn').click();
      cy.get('.card-title').should('contain', 'Edit Scheduled Task');
      cy.get('.scheduled-input-name').should('have.value', 'Daily report');
      cy.get('.scheduled-input-prompt').should('have.value', 'Write a report');
      cy.get('.scheduled-input-seed').should('have.value', 'echo seed-data');
      // A task without the setting keeps sessions deleted (back-compat)
      cy.get('.scheduled-input-savesession').should('not.be.checked');
    });

    it('save task sessions defaults to off and the payload carries false', () => {
      const getPosted = captureSchedulerPost();
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-savesession').should('not.be.checked');
      cy.get('.scheduled-input-name').type('Throwaway sessions');
      cy.get('.scheduled-input-prompt').type('Do the thing');
      cy.get('.scheduled-save-btn').click();
      cy.wrap(null).should(() => {
        expect(getPosted()).to.not.be.null;
        expect(getPosted().saveSession).to.equal(false);
      });
    });

    it('save task sessions toggle sends saveSession: true', () => {
      const getPosted = captureSchedulerPost();
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-savesession').closest('label').click();
      cy.get('.scheduled-input-name').type('Kept sessions');
      cy.get('.scheduled-input-prompt').type('Do the thing');
      cy.get('.scheduled-save-btn').click();
      cy.wrap(null).should(() => {
        expect(getPosted()).to.not.be.null;
        expect(getPosted().saveSession).to.equal(true);
      });
    });

    it('sends the sessions a task may message', () => {
      const getPosted = captureSchedulerPost();
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-name').type('Report task');
      cy.get('.scheduled-input-prompt').type('Report it');
      cy.get('.session-peer-search').type('Reports');
      cy.get('.session-peer-search').type('{enter}');
      cy.get('.session-peer-chip').should('contain', 'Reports');
      cy.get('.scheduled-save-btn').click();
      cy.wrap(null).should(() => {
        expect(getPosted()).to.not.be.null;
        expect(getPosted().allowedSessions).to.deep.equal(['session-2']);
      });
    });

    it('prefills allowed sessions when editing a task', () => {
      stubFetch();
      responseData = { tasks: [{ ...TASK, allowedSessions: ['session-2'] }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-edit-btn').click();
      cy.get('.session-peer-chip').should('contain', 'session-2');
    });

    it('prefills save session from a task that keeps its sessions', () => {
      stubFetch();
      responseData = { tasks: [{ ...TASK, saveSession: true }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-edit-btn').click();
      cy.get('.scheduled-input-savesession').should('be.checked');
    });

    it('shows a human description of the schedule', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-schedule').clear();
      cy.get('.scheduled-input-schedule').type('*/5 * * * *');
      cy.get('.field-hint').should('contain', 'Every 5 minutes');
    });

    it('validates the cron schedule and disables save', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-name').type('Test');
      cy.get('.scheduled-input-prompt').type('Do things');
      cy.get('.scheduled-input-schedule').clear();
      cy.get('.scheduled-input-schedule').type('not-a-cron');
      cy.get('.scheduled-cron-error').should('exist');
      cy.get('.scheduled-save-btn').should('be.disabled');
    });

    it('requires name and prompt', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-schedule').clear();
      cy.get('.scheduled-input-schedule').type('*/5 * * * *');
      cy.get('.scheduled-input-prompt').type('Do things');
      cy.get('.scheduled-save-btn').click();
      cy.get('.alert.danger').should('contain', 'Name and prompt are required');
    });

    it('saves a new task and returns to the list', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-name').type('Test');
      cy.get('.scheduled-input-prompt').type('Do things');
      cy.get('.scheduled-save-btn').click();
      cy.get('.scheduled-card .card-title').should('contain', 'Scheduled Tasks');
    });

    it('cancel returns to the list without saving', () => {
      stubFetch();
      responseData = { tasks: [], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-cancel-btn').click();
      cy.get('.scheduled-card .card-title').should('contain', 'Scheduled Tasks');
    });

    it('keeps the form open and shows the server error on failure', () => {
      cy.window({ log: false }).then((win) => {
        installFetchStub(win, (u, init) => {
          if (u.includes('/api/v1/scheduler/tasks') && init?.method === 'POST') {
            return { success: false, error: 'Invalid schedule: bad minute field' };
          }
          return { success: true, data: { tasks: [], runs: [] } };
        });
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.scheduled-input-name').type('Test');
      cy.get('.scheduled-input-prompt').type('Do things');
      cy.get('.scheduled-save-btn').click();
      cy.get('.alert.danger').should('contain', 'Invalid schedule');
      cy.get('.card-title').should('contain', 'New Scheduled Task');
    });

    it('sends workdirs as a path array and reveals clear-session with reuse on', () => {
      const getPosted = captureSchedulerPost();
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-new-btn').click();
      cy.get('.sortable-list-add .sortable-list-input').first().type('/home/autere/code{enter}');
      cy.get('.sortable-list-add .sortable-list-input').first().type('/home/autere/tmp{enter}');
      cy.get('.scheduled-input-clear').should('not.exist');
      cy.get('.scheduled-input-reuse').closest('label').click();
      cy.get('.scheduled-input-clear').should('exist').closest('label').click();
      cy.get('.scheduled-input-name').type('Sandboxed');
      cy.get('.scheduled-input-prompt').type('Do things');
      cy.get('.scheduled-save-btn').click();
      cy.wrap(null).should(() => {
        expect(getPosted()).to.not.be.null;
        expect(getPosted().workdirs).to.deep.equal(['/home/autere/code', '/home/autere/tmp']);
        expect(getPosted().reuseSession).to.equal(true);
        expect(getPosted().clearSession).to.equal(true);
      });
    });

    it('mutually disables saveSession and saveLastSession', () => {
      stubFetch();
      responseData = { tasks: [{ ...TASK, saveSession: true }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-edit-btn').click();
      cy.get('.scheduled-input-savesession').should('be.checked');
      cy.get('.scheduled-input-savelast').should('be.disabled');
      cy.get('.scheduled-input-savesession').closest('label').click();
      cy.get('.scheduled-input-savelast').should('be.enabled').closest('label').click();
      cy.get('.scheduled-input-savesession').should('be.disabled');
    });

    it('prefills workdirs and reuse settings when editing', () => {
      stubFetch();
      responseData = { tasks: [{
        ...TASK,
        workdirs: ['/home/autere/code'],
        reuseSession: true,
        clearSession: true,
      }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-edit-btn').click();
      cy.get('.sortable-list-item .sortable-list-input').first().should('have.value', '/home/autere/code');
      cy.get('.scheduled-input-reuse').should('be.checked');
      cy.get('.scheduled-input-clear').should('be.checked');
    });
  });

  describe('search & sort', () => {
    const A = { ...TASK, id: 't-a', name: 'Alpha', createdAt: 1000 };
    const B = { ...TASK, id: 't-b', name: 'Beta', createdAt: 2000 };
    const G = { ...TASK, id: 't-g', name: 'Gamma', createdAt: 3000 };
    const mount3 = () => {
      stubFetch();
      responseData = {
        tasks: [A, B, G],
        runs: [
          { ...RUN, runId: 'r-a', taskId: 't-a', startedAt: 5000 },
          { ...RUN, runId: 'r-b', taskId: 't-b', startedAt: 9000 },
        ],
      };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
    };
    const order = () => cy.get('.scheduled-task-name').then(($els) => $els.toArray().map((e) => e.textContent));

    it('defaults to sorting by last run, newest first, never-run tasks last', () => {
      mount3();
      cy.get('.scheduled-task-name').should(($els) => {
        expect($els.toArray().map((e) => e.textContent)).to.deep.equal(['Beta', 'Alpha', 'Gamma']);
      });
    });

    it('filters tasks by name', () => {
      mount3();
      cy.get('.scheduled-search').type('alp');
      order().should('deep.equal', ['Alpha']);
      cy.get('.scheduled-search').clear().type('zzz');
      cy.get('.scheduled-empty').should('contain', 'No tasks match "zzz"');
    });

    it('sorts by name and by created', () => {
      mount3();
      cy.get('.scheduled-sort').select('name');
      order().should('deep.equal', ['Alpha', 'Beta', 'Gamma']);
      cy.get('.scheduled-sort').select('created');
      order().should('deep.equal', ['Gamma', 'Beta', 'Alpha']);
    });

    it('hides the not-connected banner while tasks are loading', () => {
      // Fetch never resolves → stay in the loading state
      cy.stub(window, 'fetch').returns(new Promise(() => { /* never */ }));
      cy.mount(<ScheduledTasksCard sseConnected={false} />);
      cy.get('.scheduled-loading').should('exist');
      cy.get('.alert.danger').should('not.exist');
    });
  });

  describe('delete', () => {
    it('delete button uses the danger styling and confirms', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      let confirmMsg = '';
      cy.window({ log: false }).then((win) => {
        (win as any).confirm = (msg: string) => { confirmMsg = msg; return true; };
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-delete-btn').should('have.class', 'btn-danger');
      cy.get('.scheduled-delete-btn').click();
      cy.wrap(null).should(() => {
        expect(confirmMsg).to.include('Daily report');
      });
    });

    it('does not delete when confirm() is dismissed', () => {
      let deleteRequested = false;
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.window({ log: false }).then((win) => {
        (win as any).confirm = () => false;
        const origFetch = win.fetch;
        (win as any).fetch = (input: any, init: any) => {
          if (String(input).includes('/api/v1/scheduler/tasks/') && init?.method === 'DELETE') {
            deleteRequested = true;
          }
          return origFetch.call(win, input, init);
        };
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-delete-btn').click();
      cy.wrap(null).should(() => {
        expect(deleteRequested).to.be.false;
      });
    });

    it('asks for confirmation and deletes', () => {
      stubFetch();
      responseData = { tasks: [TASK], runs: [] };
      cy.on('window:confirm', (msg) => {
        expect(msg).to.include('Daily report');
        return true;
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-delete-btn').click();
      cy.get('.scheduled-task').should('have.length', 1); // refresh stub still returns the task
    });
  });

  describe('one-off cleanup', () => {
    it('shows details for a reuse/save-last task', () => {
      stubFetch();
      responseData = { tasks: [{
        ...TASK,
        reuseSession: true,
        clearSession: true,
        saveLastSession: false,
        workdirs: ['/home/autere/code'],
      }, { ...TASK, id: 'task-3', name: 'Last only', saveLastSession: true }], runs: [] };
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-task-detail').should('contain', 'Reuses one session (cleared each run)');
      cy.get('.scheduled-task-detail').should('contain', 'Workdirs: /home/autere/code');
      cy.get('.scheduled-task-detail').should('contain', 'Keeps only the last run session');
    });

    it('sends DELETE to the one-off endpoint after confirmation', () => {
      let purged = false;
      cy.window({ log: false }).then((win) => {
        (win as any).confirm = () => true;
        installFetchStub(win, (u, init) => {
          if (String(u).includes('/api/v1/scheduler/one-off-tasks') && init?.method === 'DELETE') {
            purged = true;
            return { success: true, data: { deleted: 2 } };
          }
          if (String(u).includes('/api/v1/scheduler/tasks') && !String(u).includes('/runs/')) {
            return { success: true, data: { tasks: [TASK], runs: [] } };
          }
          return { success: true };
        });
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-cleanup-btn').click();
      cy.wrap(null).should(() => {
        expect(purged).to.be.true;
      });
    });

    it('does nothing when confirmation is dismissed', () => {
      let purged = false;
      cy.window({ log: false }).then((win) => {
        (win as any).confirm = () => false;
        installFetchStub(win, (u, init) => {
          if (String(u).includes('/api/v1/scheduler/one-off-tasks') && init?.method === 'DELETE') {
            purged = true;
            return { success: true, data: { deleted: 0 } };
          }
          if (String(u).includes('/api/v1/scheduler/tasks') && !String(u).includes('/runs/')) {
            return { success: true, data: { tasks: [TASK], runs: [] } };
          }
          return { success: true };
        });
      });
      cy.mount(<ScheduledTasksCard sseConnected={true} />);
      cy.get('.scheduled-cleanup-btn').click();
      cy.wrap(null).should(() => {
        expect(purged).to.be.false;
      });
    });
  });
});
