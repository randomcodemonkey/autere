/**
 * Settings page e2e — no model turns. Mutates the enabled-models list
 * (add/remove); the mutations net out like they did in the monolith.
 */

import { waitForBackend, warmUpSession, openSettings, openSettingsSection, openModelsSection, modelsSection, openSessionsModal } from './support/helpers';

describe('autere — settings', () => {
  before(function() { this.timeout(60000); waitForBackend(); warmUpSession(); });
  beforeEach(() => { cy.visit('/'); });

  it('navigates to settings view from the menu', () => {
    openSettings();
    cy.get('#main-app').should('have.class', 'view-settings');
  });

  it('shows the settings page with its category rail', () => {
    openSettings();
    cy.get('.page-split').should('exist');
    cy.get('.page-nav-item.is-active').should('exist');
  });

  it('shows Models section with the catalog table', () => {
    openModelsSection();
    cy.get('.form-section-title').contains('Models').should('exist');
    modelsSection().find('.models-table', { timeout: 60000 }).should('exist');
    modelsSection().find('.models-table tbody tr', { timeout: 60000 }).should('have.length.greaterThan', 0);
  });

  it('models table: Update re-reads the full pi model catalog', () => {
    openModelsSection();
    // Auto-loaded on open (from pi via the backend); Update re-reads it
    modelsSection().find('.models-table tbody tr', { timeout: 60000 }).should('have.length.greaterThan', 0);
    modelsSection().contains('button', 'Update available models', { timeout: 5000 }).click();
    modelsSection().find('.models-table tbody tr', { timeout: 60000 }).should('have.length.greaterThan', 0);
    // Columns match the requested per-model controls
    const headers = ['Model', 'ID', 'Provider', 'Enabled', 'Thinking level', 'Reserved context', 'Image mode'];
    modelsSection().find('.models-table thead th').should(($ths) => {
      headers.forEach((label, i) => expect($ths.eq(i)).to.contain(label));
    });
  });

  it('shows 9Router section if extension is enabled', () => {
    openSettings();
    cy.get('.form-section-title', { timeout: 5000 }).contains('9Router').should('exist');
  });

  it('toggle fields work correctly', () => {
    // Toggles live in the Chat section; the default section (Sandbox) has
    // only a text field, and Images only exists when pi-images is installed.
    openSettingsSection('Chat');

    cy.get('.toggle', { timeout: 5000 }).should('exist');

    // Find the first toggle and verify it toggles
    cy.get('.toggle input[type="checkbox"]').first().check({ force: true }).should('be.checked');
    cy.get('.toggle input[type="checkbox"]').first().uncheck({ force: true }).should('not.be.checked');
  });

  it('save button is visible', () => {
    openSettingsSection('9Router');
    // Save action only appears while there are unsaved changes
    cy.get('.page-split-main input.input').first().click().type('x');
    cy.get('.page-split-side .btn-primary', { timeout: 5000 }).should('contain', 'Save Settings');
  });

  it('compaction summary prompt: save + final prompt preview', () => {
    openSettingsSection('Chat');
    // Fill the two new fields (textarea + number) and save — selected by
    // label since the Chat section has other number/text fields too
    cy.contains('.field', 'Compaction summary instructions').as('promptField')
      .find('textarea.input').should('have.value', '').type('Settings preview marker 6f2a');
    cy.contains('.field', 'Force compaction above (tokens)').as('guardField')
      .find('input.input').clear().type('180000');
    cy.get('.page-split-side .btn-primary', { timeout: 5000 }).should('be.visible').click();
    // The save button disappears only after the server accepts the save and
    // updates the baseline. The prompt preview refresh is awaited by its text
    // assertion below (the base pi prompt contains other common phrases).
    cy.get('body').should(($body) => {
      const error = $body.find('.alert.danger').text().trim();
      if (error) throw new Error(`Settings save failed: ${error}`);
      expect($body.find('.page-split-side .btn-primary')).to.have.length(0);
    });
    // Saving does not open the final prompt; it appears only on button click.
    cy.get('.modal-compaction-prompt').should('not.exist');
    cy.get('.settings-summary-toggle').click();
    cy.get('.modal-compaction-prompt').should('be.visible');
    cy.get('.settings-summary-text').should('contain', 'Settings preview marker 6f2a');
    cy.get('.settings-summary-text').should('contain', 'Additional focus:');
    cy.get('.modal-compaction-prompt .modal-close').click();
    cy.get('.modal-compaction-prompt').should('not.exist');
    // Reset the fields so the mutation nets out.
    cy.get('@promptField').find('textarea.input').clear();
    cy.get('@guardField').find('input.input').clear();
    cy.get('.page-split-side .btn-primary', { timeout: 5000 }).should('be.visible').click();
    cy.get('.page-split-side .btn-primary').should('not.exist');
    cy.get('.modal-compaction-prompt').should('not.exist');
  });

  it('the context bar opens the sessions page', () => {
    openSessionsModal();
  });

  it('settings view replaces the chat card', () => {
    openSettings();
    cy.get('.page-split').should('exist');
    cy.get('.stream-card').should('not.exist');
  });
});
