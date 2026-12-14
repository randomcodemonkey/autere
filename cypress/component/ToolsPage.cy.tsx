import React from 'react';
import { ToolsPage } from '../../src/frontend/components/ToolsPage';
import type { ToolScript } from '../../src/frontend/types';

const TOOL = (extra: Partial<ToolScript> = {}): ToolScript => ({
  name: 'add',
  description: 'add two numbers',
  script: 'function toolCall(a, b = 1) {\n  return a + b;\n}',
  enabled: true,
  timeoutMs: 30_000,
  allowFs: false,
  allowNet: false,
  params: [{ name: 'a', required: true }, { name: 'b', required: false }],
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  updatedBy: 'admin',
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

describe('ToolsPage', () => {
  const mount = (props: Partial<React.ComponentProps<typeof ToolsPage>> = {}) => {
    const onRefresh = cy.stub().resolves();
    cy.window({ log: false }).then((win) => stubFetch(win));
    cy.mount(
      <ToolsPage tools={[TOOL()]} loadError={null} onRefresh={onRefresh} userRole="admin" {...props} />
    );
    return onRefresh;
  };

  it('keeps the table inside its container for a long parameter list', () => {
    // Regression: nowrap parameters plus a width: 100% description overflowed
    // the card and left the description column a sliver.
    cy.viewport(900, 800);
    mount({
      tools: [TOOL({
        description: 'Fetches the current water discharge for the Kymijoki river stations from the open data API.',
        params: ['station', 'from', 'to', 'resolution', 'includeForecast', 'timezone'].map((name) => ({ name, required: false })),
      })],
    });
    cy.get('.tools-card .table-responsive').then(($wrap) => {
      expect($wrap[0].scrollWidth).to.be.at.most($wrap[0].clientWidth + 1);
    });
    cy.get('.tool-description').then(($td) => {
      expect($td[0].getBoundingClientRect().width).to.be.greaterThan(80);
    });
  });

  it('lists tools with their description, parameters and enabled state', () => {
    mount({ tools: [TOOL(), TOOL({ name: 'off', enabled: false, description: 'disabled one' })] });
    cy.get('.tools-card tbody tr').should('have.length', 2);
    cy.get('.tools-card tbody tr').eq(0).should('contain', 'add').and('contain', 'add two numbers');
    cy.get('.tool-params').eq(0).should('have.text', 'a, b?');
    cy.get('.tool-timeout').eq(0).should('have.text', '30s');
    cy.get('.tool-access').eq(0).should('have.text', '—');
    cy.get('.tool-state-on').should('have.length', 1);
    cy.get('.tools-card tbody tr.tool-disabled').should('contain', 'off');
  });

  it('shows the sandbox access each tool opted into', () => {
    mount({ tools: [TOOL({ name: 'fs', allowFs: true }), TOOL({ name: 'both', allowFs: true, allowNet: true })] });
    cy.get('.tool-access').eq(0).should('have.text', 'fs');
    cy.get('.tool-access').eq(1).should('have.text', 'fs net');
  });

  it('shows the source script to everyone (read-only for non-admins)', () => {
    mount({ userRole: 'chat' });
    cy.get('.tools-card .tool-name-btn').click();
    cy.get('.modal-tools').should('exist');
    cy.get('.tool-script-input').should('be.disabled').and('have.value', TOOL().script);
    cy.contains('button', 'Save').should('not.exist');
    cy.get('.btn-group').contains('button', 'Close').click();
    cy.get('.modal-tools').should('not.exist');
  });

  it('opens the editor when an admin clicks the tool name', () => {
    mount();
    cy.get('.tools-card .tool-name-btn').click();
    cy.get('.tool-name-input').should('be.disabled');
    cy.contains('button', 'Save').should('exist');
  });

  it('hides every mutating action from non-admins', () => {
    mount({ userRole: 'chat' });
    cy.contains('button', 'New Tool').should('not.exist');
    cy.contains('button', 'Edit').should('not.exist');
    cy.contains('button', 'Delete').should('not.exist');
  });

  it('creates a tool from the New Tool modal', () => {
    const onRefresh = mount();
    cy.contains('button', 'New Tool').click();
    cy.get('.modal-tools').should('exist');
    cy.get('.tool-name-input').clear().type('multiply');
    cy.get('.tool-description-input').type('multiply two numbers');
    cy.get('.tool-script-input').clear().type('function toolCall(x, y) { return x * y; }', { parseSpecialCharSequences: false });
    cy.contains('span', 'Network access').parent().find('input').check();
    cy.contains('button', 'Create tool').click();
    cy.get('.modal-tools').should('not.exist');
    cy.then(() => {
      expect(calls[0].method).to.equal('POST');
      expect(calls[0].url).to.contain('/api/v1/tools');
      expect(calls[0].body).to.deep.equal({
        name: 'multiply',
        description: 'multiply two numbers',
        script: 'function toolCall(x, y) { return x * y; }',
        enabled: true,
        allowFs: false,
        allowNet: true,
        timeoutMs: 30_000,
      });
      expect(onRefresh).to.have.been.called;
    });
    cy.get('.modal-tools').should('not.exist');
  });

  it('edits a tool through the same modal, keeping the name fixed', () => {
    const onRefresh = mount();
    cy.contains('button', 'Edit').click();
    cy.get('.tool-name-input').should('be.disabled').and('have.value', 'add');
    cy.get('.tool-description-input').clear().type('adds numbers');
    cy.contains('span', 'Enabled (callable)').parent().find('input').uncheck();
    cy.contains('span', 'Filesystem access').parent().find('input').check();
    cy.contains('button', 'Save').click();
    cy.get('.modal-tools').should('not.exist');
    cy.then(() => {
      expect(calls[0].method).to.equal('PUT');
      expect(calls[0].url).to.contain('/api/v1/tools/add');
      expect(calls[0].body.description).to.equal('adds numbers');
      expect(calls[0].body.enabled).to.equal(false);
      expect(calls[0].body.allowFs).to.equal(true);
      expect(calls[0].body.allowNet).to.equal(false);
      expect(onRefresh).to.have.been.called;
    });
  });

  it('deletes a tool after confirmation', () => {
    const onRefresh = mount();
    cy.stub(window, 'confirm').returns(true);
    cy.contains('button', 'Delete').click();
    cy.then(() => {
      expect(calls[0].method).to.equal('DELETE');
      expect(calls[0].url).to.contain('/api/v1/tools/add');
      expect(onRefresh).to.have.been.called;
    });
  });

  it('surfaces a save error inside the modal and stays open', () => {
    cy.window({ log: false }).then((win) => {
      calls.length = 0;
      win.fetch = () => Promise.resolve({ json: () => Promise.resolve({ success: false, error: 'script must define a function named toolCall' }) });
    });
    cy.mount(<ToolsPage tools={[TOOL()]} loadError={null} onRefresh={cy.stub().resolves()} userRole="admin" />);
    cy.contains('button', 'New Tool').click();
    cy.get('.tool-name-input').type('x');
    cy.get('.tool-description-input').type('x');
    cy.contains('button', 'Create tool').click();
    cy.get('.modal-tools .login-error').should('contain', 'toolCall');
    cy.get('.modal-tools').should('exist');
  });

  it('shows the backend load error', () => {
    mount({ tools: [], loadError: 'Failed to load tools: boom' });
    cy.get('.alert.danger').should('contain', 'boom');
  });
});
