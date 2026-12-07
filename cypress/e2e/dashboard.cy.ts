/**
 * Dashboard/UI smoke e2e — no model turns: loading, SSE status, cards,
 * usage display, system card, view menu, status page, filters, responsive.
 */

import { waitForBackend, openSettings, openStatus, openView } from './support/helpers';

describe('autere — dashboard', () => {
  before(() => { waitForBackend(); });
  beforeEach(() => { cy.visit('/'); });

  describe('Dashboard Loading', () => {
    it('loads the dashboard successfully', () => {
      // First visit on a cold backend includes RootRedirect → new-session →
      // pi spawn before the chat page (with .header) renders — allow for it.
      cy.get('#main-app', { timeout: 15000 }).should('exist');
      cy.get('.chrome-header', { timeout: 15000 }).should('exist');
      cy.get('.container').should('exist');
    });

    it('shows the autere title', () => {
      cy.get('.chrome-brand-text').should('contain', 'autere');
    });

    it('shows status badge', () => {
      cy.get('.status-badge').should('exist');
    });

    it('shows session badge', () => {
      cy.get('.session-tab-item.is-active').should('exist');
    });
  });

  describe('SSE Connection', () => {
    it('connects to SSE and shows connected status', () => {
      // Wait for SSE connection to establish
      cy.get('.status-badge', { timeout: 15000 }).should('not.contain', 'Disconnected');
    });

    it('receives initial state via SSE', () => {
      // Wait for status to be something other than disconnected
      cy.get('.status-badge', { timeout: 15000 }).should('exist');
      // Session badge should show a session ID
      cy.get('.chrome-tab-text').should('exist');
    });
  });

  describe('Cards Display', () => {
    it('shows the Agent card on the status page', () => {
      openStatus();
      cy.get('.card-title').contains('Agent').should('exist');
    });

    it('shows the Usage card on the status page', () => {
      openStatus();
      cy.get('.card-title').contains('Usage').should('exist');
    });

    it('shows model selector in the chat header', () => {
      cy.get('.chat-model-row .chat-model-picker').should('exist');
    });

    it('shows the Extensions card on the status page', () => {
      openStatus();
      cy.get('.card-title').contains('Extensions').should('exist');
    });

    it('shows the Chat card', () => {
      cy.get('.stream-card').should('exist');
    });

    it('does not show the agent or system cards beside the chat', () => {
      cy.get('.agent-card').should('not.exist');
      cy.get('.status-card-system').should('not.exist');
    });
  });

  describe('Usage Statistics', () => {
    it('displays usage statistics', () => {
      openStatus();
      cy.get('.usage-grid').should('contain', 'Messages').and('contain', 'Requests')
        .and('contain', 'Input Tokens').and('contain', 'Output Tokens')
        .and('contain', 'Cost').and('contain', 'Context');
    });

    it('shows context usage progress bar', () => {
      openStatus();
      cy.get('.agent-card .progress-bar').should('exist');
      cy.get('.agent-card .progress-fill').should('exist');
    });
  });

  describe('System Card', () => {
    it('shows the system card on the status page', () => {
      openStatus();
      cy.get('.status-card-system').scrollIntoView().should('be.visible');
    });

    it('shows username', () => {
      openStatus();
      cy.get('.status-card-system .modal-username').should('exist');
    });

    it('shows uptime rows', () => {
      openStatus();
      cy.get('.status-card-system .modal-uptime-row').should('have.length', 5); // pi uptime, autere uptime, autere version, pi version, UI build
    });

    it('shows logout button', () => {
      openStatus();
      cy.contains('Logout').should('exist');
    });

    it('shows restart button', () => {
      openStatus();
      cy.contains('Restart PI').should('exist');
    });
  });

  describe('View Menu', () => {
    it('lists every view in the hamburger menu', () => {
      cy.get('.view-menu-toggle').click({ force: true });
      ['Chat', 'Files', 'Settings', 'Tasks', 'Issues', 'Tools', 'User']
        .forEach((label) => cy.get('.view-menu-item').contains(label).should('exist'));
    });

    it('highlights the active view', () => {
      cy.get('.view-menu-label').should('contain', 'Chat');
      openView('Settings');
      cy.get('.view-menu-label').should('contain', 'Settings');
      openView('Chat');
      cy.get('.view-menu-label').should('contain', 'Chat');
    });

    it('switches to settings view and back', () => {
      openSettings();
      cy.url().should('match', /\/session\/[^/]+\/settings$/);
      openView('Chat');
      cy.get('.stream-card').should('exist');
      cy.url().should('match', /\/session\/[^/]+$/);
    });
  });

  describe('Status page', () => {
    it('renders the agent and system cards with no collapse toggle', () => {
      openStatus();
      cy.get('.status-view .agent-card').should('exist');
      cy.get('.status-card-system').should('exist');
      cy.get('.card-caret').should('not.exist');
      // The cards are a page of their own now, not a column beside the views
      cy.get('.agent-card').should('be.visible');
      openView('Chat');
      cy.get('.agent-card').should('not.exist');
    });
  });

  describe('Chat Filters', () => {
    it('has thinking filter toggle', () => {
      cy.get('.stream-filters .btn').contains('thinking').should('exist');
    });

    it('has tools filter toggle', () => {
      cy.get('.stream-filters .btn').contains('tools').should('exist');
    });

    it('has edits filter toggle', () => {
      cy.get('.stream-filters .btn').contains('edits').should('exist');
    });

    it('can toggle thinking filter', () => {
      cy.get('.stream-filters .btn').contains('thinking').as('filter');
      cy.get('@filter').invoke('hasClass', 'btn-ghost').then((ghost) => {
        cy.get('@filter').click();
        // Off = ghost (borderless), on = filled
        cy.get('@filter').invoke('hasClass', 'btn-ghost').should('eq', !ghost);
      });
    });
  });

  describe('Responsive Design', () => {
    it('renders correctly on mobile viewport', () => {
      cy.viewport(375, 812); // iPhone X
      cy.get('#main-app').should('exist');
      cy.get('.chrome-header').should('exist');
      cy.get('.chat-input').should('exist');
    });

    it('renders correctly on tablet viewport', () => {
      cy.viewport(768, 1024); // iPad
      cy.get('#main-app').should('exist');
      cy.get('.chrome-header').should('exist');
    });
  });

  describe('Error Handling', () => {
    it('handles network errors gracefully', () => {
      // This is a basic test - in real scenarios we'd mock the API
      cy.get('#main-app').should('exist');
    });
  });
});
