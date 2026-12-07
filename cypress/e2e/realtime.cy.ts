/**
 * Real-time SSE update e2e — status flips during a turn and message-count
 * growth (2 model turns).
 */

import { waitForBackend, waitForIdle, openStatus, openView } from './support/helpers';

describe('autere — realtime', () => {
  before(() => { waitForBackend(); });
  beforeEach(() => { cy.visit('/'); });

  describe('Real-time Updates', () => {
    it('updates status in real-time via SSE', function() {
      this.timeout(60000);

      // The SSE stream must be open before the turn starts: agent_start's
      // status is the only 'streaming' broadcast, and a run that starts
      // before the EventSource connects is never seen as streaming. Also wait
      // out any turn queued by the spec before this one - it would hide the
      // transition we are about to assert.
      cy.get('.status-badge', { timeout: 30000 }).should('have.class', 'status-connected');
      waitForIdle();

      // Send a message to trigger status change. The mock streams "essays"
      // over several seconds — an instant reply finishes before the badge
      // can be observed at all.
      cy.get('.chat-input').type('essays');
      cy.get('.chat-send-btn:not(.chat-steer-btn):not(.chat-followup-btn)').click({ force: true });

      // Status should change to Working
      cy.get('.status-badge', { timeout: 15000 }).should('have.class', 'status-streaming');

      // Then back to Idle after response
      cy.get('.status-badge', { timeout: 60000 }).should('have.class', 'status-connected');
    });

    it('updates message count after sending message', function() {
      this.timeout(120000);

      // The count lives on the status page; the turn is sent from chat, so the
      // two views are read one after the other.
      waitForIdle();
      const messageCount = () => cy.get('.usage-grid .stat-label').contains('Messages').parent().find('.stat-value--compact');
      openStatus();
      messageCount().invoke('text').then((text) => {
        const initialCount = parseInt(text) || 0;

        openView('Chat');
        cy.get('.chat-input').type('Count test');
        cy.get('.chat-send-btn:not(.chat-steer-btn):not(.chat-followup-btn)').click({ force: true });

        // Wait for response
        cy.get('.stream-role-assistant', { timeout: 60000 }).should('exist');

        // Wait for the turn to fully complete — the following test depends on
        // the agent being idle, and the assistant message existing only means
        // streaming STARTED.
        cy.get('.status-badge', { timeout: 90000 }).should('not.have.class', 'status-streaming');

        openStatus();
        messageCount().invoke('text').should((text) => {
          expect(parseInt(text) || 0).to.be.greaterThan(initialCount);
        });
      });
    });
  });
});
