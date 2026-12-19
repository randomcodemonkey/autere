import React from 'react';
import { IssuesPage } from '../../src/frontend/components/IssuesPage';
import type { Issue } from '../../src/frontend/types';

const ISSUE = (extra: Partial<Issue> = {}): Issue => ({
  id: 'thing',
  severity: 'error',
  content: 'thing **failed**, see [details](https://example.org/thing)',
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  acknowledged: false,
  ...extra,
});

const calls: { url: string; method: string; body: any }[] = [];

function stubFetch(win: any) {
  calls.length = 0;
  win.fetch = (input: any, init: any) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {} }) });
  };
}

describe('IssuesPage', () => {
  const mount = (props: Partial<React.ComponentProps<typeof IssuesPage>> = {}) => {
    const onRefresh = cy.stub().resolves();
    cy.window({ log: false }).then((win) => stubFetch(win));
    cy.mount(
      <IssuesPage issues={[ISSUE()]} loadError={null} onRefresh={onRefresh} {...props} />
    );
    return onRefresh;
  };

  it('renders issues in the given order (last updated first)', () => {
    cy.mount(
      <IssuesPage
        issues={[ISSUE({ id: 'newest' }), ISSUE({ id: 'older', updatedAt: Date.now() - 3600_000 })]}
        loadError={null}
        onRefresh={cy.stub().resolves()}
      />
    );
    cy.get('.issues-card tbody tr').then(($rows) => {
      expect($rows.eq(0)).to.contain('newest');
      expect($rows.eq(1)).to.contain('older');
    });
  });

  it('renders markdown content and the severity', () => {
    mount();
    cy.get('.issue-content strong').should('have.text', 'failed');
    cy.get('.issue-content a').should('have.attr', 'href', 'https://example.org/thing');
    cy.get('.issue-severity').should('have.text', 'error');
    cy.get('.issue-severity').should('have.class', 'issue-severity-error');
  });

  it('marks unacknowledged issues and only offers Acknowledge for them', () => {
    mount({ issues: [ISSUE({ id: 'fresh' }), ISSUE({ id: 'done', acknowledged: true })] });
    cy.get('.issue-new').should('have.length', 1);
    cy.get('tr.issue-unacknowledged').should('contain', 'fresh');
    cy.get('tr.issue-acknowledged').should('contain', 'done');
    cy.get('button').contains('Acknowledge').should('have.length', 1);
  });

  it('acknowledges an issue and refreshes the list', () => {
    const onRefresh = mount();
    cy.get('button').contains('Acknowledge').click();
    cy.then(() => {
      expect(calls[0].method).to.equal('PUT');
      expect(calls[0].url).to.contain('/api/v1/issues/thing');
      expect(calls[0].body).to.deep.equal({ acknowledged: true });
      expect(onRefresh).to.have.been.called;
    });
  });

  it('offers "create session" only when a handler is given and passes the issue', () => {
    cy.mount(<IssuesPage issues={[ISSUE({ id: 'backup-job' })]} loadError={null} onRefresh={cy.stub().resolves()} />);
    cy.get('.issue-create-session').should('not.exist');

    const onCreateSession = cy.stub().as('onCreateSession');
    cy.mount(<IssuesPage issues={[ISSUE({ id: 'backup-job' })]} loadError={null} onRefresh={cy.stub().resolves()} onCreateSession={onCreateSession} />);
    cy.get('.issue-create-session').click();
    cy.get('@onCreateSession').should('have.been.calledWithMatch', { id: 'backup-job', severity: 'error' });
  });

  it('deletes an issue after confirmation', () => {    const onRefresh = mount();
    cy.stub(window, 'confirm').returns(true);
    cy.get('button').contains('Delete').click();
    cy.then(() => {
      expect(calls[0].method).to.equal('DELETE');
      expect(calls[0].url).to.contain('/api/v1/issues/thing');
      expect(onRefresh).to.have.been.called;
    });
  });

  it('does not delete when the confirmation is dismissed', () => {
    mount();
    cy.stub(window, 'confirm').returns(false);
    cy.get('button').contains('Delete').click();
    cy.then(() => expect(calls).to.have.length(0));
  });

  it('keeps the id column readable in the desktop table', () => {
    // Regression: the content column asked for width: 100% while the id cell
    // wrapped per character, so the id column collapsed to one letter per
    // line and the row grew to the length of the id.
    cy.viewport(1280, 800);
    cy.mount(<IssuesPage issues={[ISSUE({ id: 'jenkins-flex-component-tests-develop' })]} loadError={null} onRefresh={cy.stub().resolves()} />);
    cy.get('.issue-id').then(($td) => {
      expect($td[0].getBoundingClientRect().width).to.be.greaterThan(100);
    });
  });

  it('wraps long code lines on mobile instead of scrolling the cards sideways', () => {
    // Regression: fenced code kept white-space: pre, so one long log line set
    // the table's min-content width and the mobile cards scrolled sideways.
    cy.viewport(390, 800);
    const code = 'WARNING (MainThread) [homeassistant.components.http] ' + 'a'.repeat(120);
    cy.mount(<IssuesPage issues={[ISSUE({ content: 'Classifier flagged web-attack\n\n```\n' + code + '\n```' })]} loadError={null} onRefresh={cy.stub().resolves()} />);
    cy.get('.issue-content pre').should('exist');
    cy.get('.issues-card .table-responsive').then(($wrap) => {
      expect($wrap[0].scrollWidth).to.be.at.most($wrap[0].clientWidth + 1);
    });
  });

  it('shows an empty state and surfaces load errors', () => {
    cy.mount(<IssuesPage issues={[]} loadError={null} onRefresh={cy.stub().resolves()} />);
    cy.get('.issues-empty').should('contain', 'No issues');

    cy.mount(<IssuesPage issues={[]} loadError="Failed to load issues: boom" onRefresh={cy.stub().resolves()} />);
    cy.get('.alert.danger').should('contain', 'boom');
  });
});
