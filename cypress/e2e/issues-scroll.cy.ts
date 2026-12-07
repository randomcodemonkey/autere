import { waitForBackend, warmUpSession, openView } from './support/helpers';

const ids = ['e2e-scroll-1', 'e2e-scroll-2', 'e2e-scroll-3', 'e2e-scroll-4', 'e2e-scroll-5'];

describe('Issues view scrolling', () => {
  before(() => {
    waitForBackend();
    warmUpSession();
  });

  afterEach(() => {
    ids.forEach((id) => {
      cy.request({ method: 'DELETE', url: `/api/v1/issues/${id}`, failOnStatusCode: false });
    });
  });

  // The issues view is a document: the content sheet scrolls, so every card is
  // reachable on a phone instead of being clipped by the pinned frame.
  it('scrolls the content sheet to reach the last issue on a phone', () => {
    ids.forEach((id, i) => {
      cy.request({
        method: 'POST',
        url: '/api/v1/issues',
        body: { id, content: `Scroll check ${i} - ${'filler '.repeat(40)}`, severity: 'info' },
      });
    });
    cy.viewport(390, 844);
    warmUpSession();
    openView('Issues');
    cy.get('.issues-card tbody tr.issue-unacknowledged', { timeout: 10000 }).should('have.length', ids.length);
    cy.get('.chrome-content')
      .should('have.class', 'chrome-content--scroll')
      .then(($el) => {
        const el = $el[0] as HTMLElement;
        expect(el.scrollHeight, 'content overflows the sheet').to.be.greaterThan(el.clientHeight + 100);
        el.scrollTop = el.scrollHeight;
      });
    cy.get('.issues-card tbody tr').last().then(($row) => {
      const r = $row[0].getBoundingClientRect();
      expect(r.bottom, 'last issue card is on screen').to.be.lessThan(845);
      expect(r.top, 'last issue card is on screen').to.be.greaterThan(-1);
    });
  });
});
