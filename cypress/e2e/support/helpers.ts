/**
 * Shared helpers for the e2e specs. Each spec file is an independent group —
 * the helpers keep page-interaction boilerplate out of the specs.
 */

/** Wait for the backend (started by run-e2e.ts on a random port) to be up. */
export function waitForBackend(): void {
  cy.request({ url: '/api/v1/session/state', retryOnStatusCodeFailure: true, timeout: 5000 })
    .its('status').should('eq', 200);
}

/** Warm up a COLD backend: the first visit triggers RootRedirect → new
 *  session → pi spawn. Call in a spec's before() so the first test's
 *  short-timeout assertions don't race the spawn. */
export function warmUpSession(): void {
  cy.visit('/');
  cy.get('.chat-input', { timeout: 30000 }).should('exist');
}

/** Wait until the viewed session is genuinely idle: no turn running and no
 *  queued steer/follow-up about to start one. Specs share one session, and a
 *  prompt left over from an earlier spec runs as its own turn - a status
 *  assertion started in that window would never see the transition it wants.
 *  Checks twice, because a queued turn only reveals itself as "streaming". */
export function waitForIdle(): void {
  const idle = () => {
    cy.get('.chat-abort-btn', { timeout: 120000 }).should('not.exist');
    cy.get('.status-badge', { timeout: 120000 }).should('have.class', 'status-connected');
  };
  idle();
  cy.wait(500);
  idle();
}

/** Open a header view through the hamburger dropdown (the only view menu). */
export function openView(label: string): void {
  cy.get('.view-menu-toggle', { timeout: 5000 }).click({ force: true });
  cy.get('.view-menu-item', { timeout: 5000 }).contains(label).click();
}

/** Open the settings view via the header view menu. */
export function openSettings(): void {
  openView('Settings');
  cy.get('.page-split', { timeout: 5000 }).should('be.visible');
}

/** Open a specific settings section via the page rail (one section renders
 *  at a time). */
export function openSettingsSection(label: string): void {
  openSettings();
  cy.get('.page-nav-item', { timeout: 5000 }).contains(label).click();
}

/** Open the status page: the Agent and System cards live there, not beside
 *  the other views. The status pill in the header is the way in. */
export function openStatus(): void {
  cy.get('.status-badge', { timeout: 5000 }).click();
  cy.get('.status-view', { timeout: 5000 }).should('be.visible');
}

/** Scope to the Models section — the settings page has TWO sortable lists. */
export function modelsSection(): Cypress.Chainable<JQuery<HTMLElement>> {
  return cy.get('.form-section:has(.form-section-title:contains("Models"))');
}

/** Open the Models settings section and return its scope. */
export function openModelsSection(): Cypress.Chainable<JQuery<HTMLElement>> {
  openSettingsSection('Models');
  return modelsSection().should('be.visible');
}

/** Open the sessions page from the context bar. */
export function openSessionsModal(): void {
  cy.get('.chrome-context-actions .btn', { timeout: 5000 }).contains('Sessions').click();
  cy.get('.sessions-page', { timeout: 5000 }).should('be.visible');
}

/** Write a minimal idle session jsonl into the e2e env (no pi spawn). */
export function seedIdleSession(name: string): Cypress.Chainable<string> {
  const id = `seed-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return cy.task('seedSession', { id, name }).should('eq', true).then(() => id);
}
